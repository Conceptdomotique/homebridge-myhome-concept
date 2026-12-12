/*jshint esversion: 6,node: true,-W041: false */
var mh = require('./lib/mhclient');
var sprintf = require("sprintf-js").sprintf, inherits = require("util").inherits;
var events = require('events'), util = require('util'), fs = require('fs');
var Accessory, Characteristic, Service, UUIDGen;
var Formats, Perms, Units, PERM_READ, PERM_WRITE, PERM_NOTIFY; // Homebridge v2 : récupérés depuis api.hap (voir module.exports)
var moment = require('moment');
var correctingInterval = require('correcting-interval');
const version = require('./package.json').version;
const Format = require('util').format;
var hexToBase64 = function (val) {
	return Buffer.from(('' + val).replace(/[^0-9A-F]/ig, ''), 'hex').toString('base64');
};
var base64ToHex = function (val) {
	if (!val)
		return val;
	return Buffer.from(val, 'base64').toString('hex');
};
var numToHex = function (val, len) {
	var s = Number(val >>> 0).toString(16);
	if (s.length % 2 != 0) {
		s = '0' + s;
	}
	if (len) {
		return ('0000000000000' + s).slice(-1 * len);
	}
	return s;
};
var swap16 = function (val) {
	return ((val & 0xFF) << 8)
		| ((val >>> 8) & 0xFF);
};
var swap32 = function (val) {
	return ((val & 0xFF) << 24)
		| ((val & 0xFF00) << 8)
		| ((val >>> 8) & 0xFF00)
		| ((val >>> 24) & 0xFF);
};
/* True if the accessory belongs to the given OpenWebNet group (member via the
 * "groups" config array) or is itself the MHGroup controller of that group. */
var deviceInGroup = function (accessory, group) {
	if (accessory.group !== undefined && accessory.group !== null && accessory.group == group) return true;
	if (accessory.groups && accessory.groups.length) {
		for (var i = 0; i < accessory.groups.length; i++) {
			if (accessory.groups[i] == group) return true;
		}
	}
	return false;
};

/*
 * Options de l'historique Eve (fakegato-history). Il est toujours stocké en local,
 * dans le dossier de Homebridge : l'option « googleDrive » des versions précédentes
 * demandait une autorisation saisie dans une console interactive au premier démarrage,
 * et exigeait le module googleapis qui n'est pas installé avec le plugin.
 */
var historyOptions = function (device, disableTimer) {
	if (device.config.storage && device.config.storage !== 'fs' && !historyOptions.warned) {
		historyOptions.warned = true;
		device.log.warn("L'option \"storage\": \"" + device.config.storage + "\" n'est plus prise en charge : " +
			"l'historique Eve est enregistré dans le dossier de Homebridge.");
	}
	var options = { storage: 'fs' };
	if (disableTimer) options.disableTimer = true;
	return options;
};

/*
 * Durées lues dans la config, en secondes. Node transforme tout délai de minuterie
 * supérieur à 2^31-1 ms (environ 24,8 jours) en délai de 1 ms : une valeur trop grande
 * ferait donc partir la minuterie immédiatement. On borne chaque durée et on prévient.
 */
var SECONDS_LIMITS = {
	time: { min: 0, max: 600 },       // MHBlind, MHGroup : temps de course
	timer: { min: 1, max: 86400 },    // MHTimedRelay, MHIrrigation : durée par défaut
	duration: { min: 1, max: 3600 },  // MHDryContact (mouvement) : remise à zéro
	refresh: { min: 1, max: 3600 },   // MHPowerMeter : intervalle de mise à jour
};
var configSeconds = function (device, key, fallback) {
	var limits = SECONDS_LIMITS[key];
	var raw = device.config[key];
	var value = Number(raw);
	if (raw === undefined || raw === null || raw === '' || !isFinite(value)) value = fallback;
	var bounded = Math.min(limits.max, Math.max(limits.min, value));
	if (bounded !== value) {
		var log = device.log || (device.config.parent && device.config.parent.log);
		if (log) log.warn("\"" + device.name + "\" : " + key + " = " + raw + " s hors limites, " +
			bounded + " s utilisé (de " + limits.min + " à " + limits.max + " s).");
	}
	return bounded;
};

module.exports = function (homebridge) {
	Service = homebridge.hap.Service;
	Characteristic = homebridge.hap.Characteristic;
	Accessory = homebridge.platformAccessory;
	UUIDGen = homebridge.hap.uuid;

	// Homebridge v2 (HAP-NodeJS v1) : les enums ne sont plus exposés via la classe
	// Characteristic. On les prend sur api.hap, avec repli sur Characteristic.* pour
	// rester compatible Homebridge v1.
	Formats = homebridge.hap.Formats || Characteristic.Formats;
	Perms   = homebridge.hap.Perms   || Characteristic.Perms;
	Units   = homebridge.hap.Units   || Characteristic.Units;
	// HAP-NodeJS v1 a supprimé les alias Perms.READ / Perms.WRITE.
	PERM_READ   = Perms.PAIRED_READ  || Perms.READ;
	PERM_WRITE  = Perms.PAIRED_WRITE || Perms.WRITE;
	PERM_NOTIFY = Perms.NOTIFY;

	// Homebridge v2 : Characteristic.getValue() a été supprimé. Ce plugin l'utilise
	// partout pour rafraîchir une caractéristique (déclencher le handler 'get' et
	// pousser la valeur vers HomeKit). On réinstalle une implémentation compatible v2
	// basée sur emit('get') + updateValue, ce qui évite de modifier tous les appels.
	if (typeof Characteristic.prototype.getValue !== 'function') {
		Characteristic.prototype.getValue = function (callback, context, connectionID) {
			var self = this;
			if (this.listeners('get').length > 0) {
				this.emit('get', function (err, value) {
					if (!err && value !== undefined && value !== null) {
						self.updateValue(value);
					}
					if (typeof callback === 'function') {
						callback(err, err ? undefined : self.value);
					}
				}, context, connectionID);
			} else if (typeof callback === 'function') {
				callback(null, this.value);
			}
		};
	}

	var FakeGatoHistoryService = require('fakegato-history')(homebridge);

	/*
	 * Caractéristiques et services sur mesure (Elgato Eve et propres au plugin).
	 *
	 * HAP-NodeJS v1 (Homebridge 2) déclare Characteristic et Service comme des classes
	 * ES : l'ancien motif `Characteristic.call(this, ...)` + `util.inherits` lève
	 * « Class constructor cannot be invoked without 'new' » et l'accessoire entier ne
	 * se chargeait pas. On passe par de vraies sous-classes, qui fonctionnent aussi
	 * avec Homebridge 1.x. Les UUID et les propriétés sont inchangés.
	 */
	var defineCharacteristic = function (displayName, uuid, props) {
		var CustomCharacteristic = class extends Characteristic {
			constructor() {
				super(displayName, uuid, props);
				this.value = this.getDefaultValue();
			}
		};
		CustomCharacteristic.UUID = uuid;
		return CustomCharacteristic;
	};
	var defineService = function (uuid, characteristics) {
		var CustomService = class extends Service {
			constructor(displayName, subtype) {
				super(displayName, uuid, subtype);
				characteristics().forEach(function (characteristic) {
					this.addCharacteristic(characteristic);
				}.bind(this));
			}
		};
		CustomService.UUID = uuid;
		return CustomService;
	};
	var EVE = function (code) { return 'E863F' + code + '-079E-48FF-8F27-9C2605A29F52'; };

	LegrandMyHome.CurrentPowerConsumption = defineCharacteristic('Consumption', EVE('10D'), {
		format: Formats.UINT16, unit: "Watts", maxValue: 100000, minValue: 0, minStep: 1,
		perms: [PERM_READ, PERM_NOTIFY]
	});
	LegrandMyHome.TotalConsumption = defineCharacteristic('Energy', EVE('10C'), {
		format: Formats.FLOAT, unit: "kWh", maxValue: 100000000000, minValue: 0, minStep: 0.001,
		perms: [PERM_READ, PERM_NOTIFY]
	});
	LegrandMyHome.ResetTotal = defineCharacteristic('Reset', EVE('112'), {
		format: Formats.UINT32, perms: [PERM_READ, PERM_NOTIFY, PERM_WRITE]
	});
	LegrandMyHome.Sensitivity = defineCharacteristic('Sensitivity', EVE('120'), {
		format: Formats.UINT16, maxValue: 7, minValue: 0, minStep: 1, perms: [PERM_READ, PERM_WRITE]
	});
	LegrandMyHome.Duration = defineCharacteristic('Duration', EVE('12D'), {
		format: Formats.UINT16, maxValue: 3600, minValue: 0, minStep: 1, perms: [PERM_READ, PERM_WRITE]
	});
	LegrandMyHome.LastActivation = defineCharacteristic('LastActivation', EVE('11A'), {
		format: Formats.UINT32, perms: [PERM_READ, PERM_WRITE, PERM_NOTIFY]
	});
	LegrandMyHome.TimesOpened = defineCharacteristic('TimesOpened', EVE('129'), {
		format: Formats.UINT32, perms: [PERM_READ, PERM_WRITE, PERM_NOTIFY]
	});
	LegrandMyHome.Char118 = defineCharacteristic('Char118', EVE('118'), {
		format: Formats.UINT32, perms: [PERM_READ, PERM_WRITE, PERM_NOTIFY]
	});
	LegrandMyHome.Char119 = defineCharacteristic('Char119', EVE('119'), {
		format: Formats.UINT32, perms: [PERM_READ, PERM_WRITE, PERM_NOTIFY]
	});
	LegrandMyHome.Char131 = defineCharacteristic('Char131', EVE('131'), {
		format: Formats.DATA, perms: [PERM_READ, PERM_WRITE, PERM_NOTIFY]
	});
	LegrandMyHome.Char11D = defineCharacteristic('Char11D', EVE('11D'), {
		format: Formats.DATA, perms: [PERM_READ, PERM_WRITE, PERM_NOTIFY]
	});
	LegrandMyHome.SimpleBoolean = defineCharacteristic('Esegui', '6C716596-A86D-4810-86A7-6F258DE448C3', {
		format: Formats.BOOL, perms: [PERM_READ, PERM_WRITE, PERM_NOTIFY]
	});

	LegrandMyHome.PowerMeterService = defineService('00000001-0000-1777-8000-775D67EC4377', function () {
		return [LegrandMyHome.CurrentPowerConsumption, LegrandMyHome.TotalConsumption, LegrandMyHome.ResetTotal];
	});
	LegrandMyHome.FakeGatoHistoryService = FakeGatoHistoryService;
	LegrandMyHome.ControlledLoadService = defineService('D43133F2-9BDE-4731-9FF2-B427189DCB4A', function () {
		return [Characteristic.OutletInUse, Characteristic.Active];
	});
	LegrandMyHome.ScenarioService = defineService('524C7C75-1D86-44BA-A923-554BDA240EE5', function () {
		return [Characteristic.Active, LegrandMyHome.SimpleBoolean];
	});
	LegrandMyHome.RainSensorService = defineService('9018CDC8-DEF9-49D5-A969-63F8CCAAB1A6', function () {
		return [Characteristic.CurrentRelativeHumidity];
	});

	homebridge.registerPlatform(PLUGIN_NAME, PLATFORM_NAME, LegrandMyHome);

};

const PLUGIN_NAME = "homebridge-myhome-concept";
const PLATFORM_NAME = "LegrandMyHome";

/* Type d'accessoire déclaré dans la config -> classe qui l'implémente. */
const DEVICE_TYPES = {
	MHRelay: function () { return MHRelay; },
	MHOutlet: function () { return MHRelay; },
	MHBlind: function () { return MHBlind; },
	MHBlindAdvanced: function () { return MHBlindAdvanced; },
	MHTimedRelay: function () { return MHTimedRelay; },
	MHRain: function () { return MHRain; },
	MHDimmer: function () { return MHDimmer; },
	MHThermostat: function () { return MHThermostat; },
	MHExternalThermometer: function () { return MHThermometer; },
	MHDryContact: function () { return MHDryContact; },
	MHAux: function () { return MHAux; },
	MHScenario: function () { return MHScenario; },
	MHPowerMeter: function () { return MHPowerMeter; },
	MHAlarm: function () { return MHAlarm; },
	MHControlledLoad: function () { return MHControlledLoad; },
	MHIrrigation: function () { return MHIrrigation; },
	MHGroup: function () { return MHGroup; },
};

/*
 * Plateforme dynamique.
 *
 * Jusqu'à la 1.x, le plugin était une plateforme statique : Homebridge créait les
 * accessoires à chaque démarrage à partir de accessories(callback). La plateforme est
 * désormais dynamique : les accessoires sont mis en cache par Homebridge, restaurés
 * via configureAccessory(), puis complétés dans didFinishLaunching.
 *
 * Pour qu'une installation existante garde ses accessoires dans HomeKit (pièces,
 * scènes, automatisations), l'UUID de chaque accessoire est calculé exactement comme
 * Homebridge le faisait pour une plateforme statique :
 *     uuid.generate(`${nom de la plateforme dans la config}:${nom de l'accessoire}`)
 * Les services gardent leur type et leur sous-type ; Homebridge réattribue donc les
 * mêmes identifiants HomeKit (AID/IID) depuis son cache d'identifiants.
 */
class LegrandMyHome {
	constructor(log, config, api) {
		this.log = log;
		this.config = config || {};
		this.api = api;
		this.ready = false;
		this.devices = [];
		this.lightBuses = [];
		this.cachedAccessories = new Map();

		if (!this.config.ipaddress) {
			this.log.warn("Aucune adresse de passerelle (\"ipaddress\") configurée : le plugin ne démarre pas. " +
				"Configurez-le depuis l'interface Homebridge.");
			return;
		}

		this.controller = new mh.MyHomeClient(this.config.ipaddress, this.config.port || 20000,
			this.config.ownpassword, this.config.setclock, this);

		var devices = Array.isArray(this.config.devices) ? this.config.devices : [];
		devices.forEach(function (deviceConfig, index) {
			this.createDevice(deviceConfig, index);
		}.bind(this));

		this.log.info("LegrandMyHome for MyHome Gateway at " + this.config.ipaddress + ":" + (this.config.port || 20000));

		if (this.api && typeof this.api.on === 'function') {
			this.api.on('didFinishLaunching', function () {
				this.syncAccessories();
				this.controller.start();
			}.bind(this));
			this.api.on('shutdown', function () {
				this.controller.stop();
			}.bind(this));
		}
	}

	/* Crée l'objet d'un appareil de la config ; un appareil invalide est ignoré, pas fatal. */
	createDevice(deviceConfig, index) {
		if (!deviceConfig || typeof deviceConfig !== 'object') {
			this.log.warn("Appareil n°" + (index + 1) + " ignoré : entrée de configuration invalide.");
			return;
		}
		var type = DEVICE_TYPES[deviceConfig.accessory];
		if (!type) {
			this.log.warn("Appareil \"" + (deviceConfig.name || index + 1) + "\" ignoré : type \"" +
				deviceConfig.accessory + "\" inconnu.");
			return;
		}
		if (!deviceConfig.name) {
			this.log.warn("Appareil n°" + (index + 1) + " (" + deviceConfig.accessory + ") ignoré : il n'a pas de nom.");
			return;
		}
		try {
			deviceConfig.parent = this;
			this.devices.push(new (type())(this.log, deviceConfig));
		} catch (e) {
			this.log.error("Appareil \"" + deviceConfig.name + "\" ignoré : " + (e && e.message ? e.message : e));
		}
	}

	/* Homebridge restaure chaque accessoire mis en cache avant didFinishLaunching. */
	configureAccessory(accessory) {
		this.cachedAccessories.set(accessory.UUID, accessory);
	}

	/* UUID identique à celui que Homebridge calculait pour la plateforme statique. */
	accessoryUUID(device) {
		var platformType = this.config.platform || PLATFORM_NAME;
		return UUIDGen.generate(platformType + ":" + device.name);
	}

	syncAccessories() {
		var added = [], updated = [], kept = new Set();

		this.devices = this.devices.filter(function (device) {
			var uuid = this.accessoryUUID(device);
			if (kept.has(uuid)) {
				this.log.error("Appareil \"" + device.name + "\" ignoré : un autre appareil porte déjà ce nom. " +
					"Chaque appareil doit avoir un nom unique.");
				return false;
			}
			try {
				var accessory = this.cachedAccessories.get(uuid);
				var isNew = !accessory;
				if (isNew) {
					accessory = new this.api.platformAccessory(device.name, uuid);
				}
				this.attachServices(accessory, device);
				accessory.context.accessory = device.config.accessory;
				accessory.context.address = device.config.address;
				kept.add(uuid);
				(isNew ? added : updated).push(accessory);
				return true;
			} catch (e) {
				this.log.error("Erreur lors de la création de l'accessoire \"" + device.name + "\" : " +
					(e && e.message ? e.message : e));
				return false;
			}
		}.bind(this));

		if (added.length > 0) {
			added.forEach(function (a) { this.log.info("Ajout de l'accessoire \"" + a.displayName + "\""); }.bind(this));
			this.api.registerPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, added);
		}
		if (updated.length > 0) {
			this.api.updatePlatformAccessories(updated);
		}

		var stale = [];
		this.cachedAccessories.forEach(function (accessory, uuid) {
			if (!kept.has(uuid)) stale.push(accessory);
		});
		if (stale.length > 0) {
			stale.forEach(function (a) { this.log.info("Retrait de l'accessoire \"" + a.displayName + "\" (absent de la configuration)"); }.bind(this));
			this.api.unregisterPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, stale);
		}
	}

	/*
	 * Les services d'un accessoire restauré du cache n'ont plus leurs handlers : on les
	 * remplace par ceux que construit l'appareil, comme le faisait Homebridge pour une
	 * plateforme statique (fusion du service AccessoryInformation, ajout des autres).
	 */
	attachServices(accessory, device) {
		var services = (device.getServices() || []).filter(function (s) { return !!s; });
		if (services.length === 0) {
			throw new Error("l'appareil ne fournit aucun service");
		}
		var infoUUID = Service.AccessoryInformation.UUID;

		accessory.services.slice().forEach(function (service) {
			if (service.UUID !== infoUUID) accessory.removeService(service);
		});

		var information = accessory.getService(Service.AccessoryInformation);
		services.forEach(function (service) {
			if (service.UUID === infoUUID) {
				service.setCharacteristic(Characteristic.Name, device.name);
				service.getCharacteristic(Characteristic.Identify).removeAllListeners('set');
				information.replaceCharacteristicsFromService(service);
			} else {
				accessory.addService(service);
			}
		});

		accessory.removeAllListeners('identify');
		if (typeof device.identify === 'function') {
			accessory.on('identify', function () {
				try {
					device.identify(function () { });
				} catch (e) {
					this.log.error("Erreur pendant l'identification de \"" + device.name + "\" : " + e);
				}
			}.bind(this));
		}
	}

	onMonitor(_frame) {

	}

	onConnect() {
		this.devices.forEach(function (accessory) {
			if (accessory.thermostatService !== undefined)
				this.controller.getThermostatStatus(accessory.address);
			if (accessory.contactSensorService !== undefined || accessory.dryContactService !== undefined)
				this.controller.getContactState(accessory.address);
			if (accessory.windowCoveringPlusService !== undefined)
				this.controller.getAdvancedBlindState(accessory.address);
			if (accessory.lightBulbService !== undefined && accessory.pul == true)
				this.controller.getRelayState(accessory.address);
			if (accessory.rainService !== undefined && accessory.pul == true)
				this.controller.getRelayState(accessory.address);
			if (accessory.IrrigationService !== undefined && accessory.pul == true)
				this.controller.getRelayState(accessory.address);
			if (accessory.alarmService !== undefined)
				this.controller.getAlarmState();
			if (accessory.scenarioService !== undefined)
				this.controller.getScenarioState(accessory.address);
		}.bind(this));
	}

	onRelay(_address, _onoff) {

		var address = _address.split("/");
		if (address.length != 3) return "";
		var a = parseInt(address[1]), pl = parseInt(address[2]);

		if (pl != 0)
			this.devices.forEach(function (accessory) {
				if (accessory.address == _address && accessory.lightBulbService !== undefined) {
					accessory.power = _onoff;
					accessory.bri = _onoff * 100;
					accessory.lightBulbService.getCharacteristic(Characteristic.On).getValue(null);
				}
				if (accessory.address == _address && accessory.rainService !== undefined) {
					accessory.power = _onoff;
					accessory.rainService.getCharacteristic(Characteristic.CurrentRelativeHumidity).getValue(null);
				}
				if (accessory.address == _address && accessory.OutletService !== undefined) {
					accessory.power = _onoff;
					accessory.OutletService.getCharacteristic(Characteristic.On).getValue(null);
				}
				if (accessory.address == _address && accessory.IrrigationService !== undefined) {
					accessory.power = _onoff;
					accessory.IrrigationService.getCharacteristic(Characteristic.Active).getValue(null);
					accessory.IrrigationService.getCharacteristic(Characteristic.InUse).getValue(null);
				}
			}.bind(this));
		else
			if (a == 0)
				this.devices.forEach(function (accessory) {
					if (accessory.lightBulbService !== undefined && accessory.pul == false) {
						accessory.power = _onoff;
						accessory.bri = _onoff * 100;
						accessory.lightBulbService.getCharacteristic(Characteristic.On).getValue(null);
					}
					if (accessory.address == _address && accessory.rainService !== undefined) {
						accessory.power = _onoff;
						accessory.rainService.getCharacteristic(Characteristic.CurrentRelativeHumidity).getValue(null);
					}
					if (accessory.address == _address && accessory.OutletService !== undefined) {
						accessory.power = _onoff;
						accessory.OutletService.getCharacteristic(Characteristic.On).getValue(null);
					}
				}.bind(this));
			else
				this.devices.forEach(function (accessory) {
					if (accessory.ambient == a && accessory.lightBulbService !== undefined && accessory.pul == false) {
						accessory.power = _onoff;
						accessory.bri = _onoff * 100;
						accessory.lightBulbService.getCharacteristic(Characteristic.On).getValue(null);
					}
					if (accessory.address == _address && accessory.rainService !== undefined) {
						accessory.power = _onoff;
						accessory.rainService.getCharacteristic(Characteristic.CurrentRelativeHumidity).getValue(null);
					}
					if (accessory.address == _address && accessory.OutletService !== undefined) {
						accessory.power = _onoff;
						accessory.OutletService.getCharacteristic(Characteristic.On).getValue(null);
					}
				}.bind(this));
	}

	onContactSensor(_address, _state) {
		this.devices.forEach(function (accessory) {
			if (accessory.address == _address && accessory.contactSensorService !== undefined) {
				accessory.state = _state;
				accessory.contactSensorService.getCharacteristic(Characteristic.ContactSensorState).getValue(null);
			}
		}.bind(this));
	}

	onScenarioEnable(_address, _state) {
		this.devices.forEach(function (accessory) {
			if (accessory.scenarioService !== undefined && accessory.address == _address) {
				accessory.state = _state;
				accessory.scenarioService.getCharacteristic(Characteristic.Active).getValue(null);
			}
		}.bind(this));
	}

	onScenarioRun(_address, _state) {
		this.devices.forEach(function (accessory) {
			if (accessory.scenarioService !== undefined && accessory.address == _address) {
				accessory.running = _state;
				accessory.scenarioService.getCharacteristic(LegrandMyHome.SimpleBoolean).getValue(null);
			}
		}.bind(this));
	}

	onRelayDuration(_address, _value) {
		this.devices.forEach(function (accessory) {
			if (accessory.address == _address && accessory.IrrigationService !== undefined) {
				if (accessory.power) {
					accessory.RemDuration = _value;
					if (accessory.timerHandle != undefined)
						clearInterval(accessory.timerHandle);
					accessory.timerHandle = setInterval(function () {
						accessory.IrrigationService.setCharacteristic(Characteristic.RemainingDuration, accessory.RemDuration);
						accessory.RemDuration--;
						if (accessory.RemDuration == 0)
							clearInterval(accessory.timerHandle);
					}.bind(this), 1000);
				}
			}
		}.bind(this));
	}


	onDryContact(_address, _state) {
		this.devices.forEach(function (accessory) {
			if (accessory.address == _address && accessory.dryContactService !== undefined) {

				switch (accessory.type) {
					case 'Contact':
						accessory.state = _state;
						accessory.dryContactService.getCharacteristic(Characteristic.ContactSensorState).getValue(null);
						break;
					case 'Leak':
						accessory.state = _state; accessory.dryContactService.getCharacteristic(Characteristic.LeakDetected).getValue(null);
						break;
					case 'Motion':
						if (_state == true) {
							accessory.state = true;
							accessory.dryContactService.getCharacteristic(Characteristic.MotionDetected).getValue(null);
							clearTimeout(accessory.durationhandle);
							accessory.durationhandle = setTimeout(function () {
								accessory.state = false;
								accessory.dryContactService.getCharacteristic(Characteristic.MotionDetected).getValue(null);
							}.bind(this), accessory.duration * 1000);
						}
						else
							if (accessory.firstGet == true) {
								accessory.state = _state;
								accessory.dryContactService.getCharacteristic(Characteristic.MotionDetected).getValue(null);
							}
						break;
					default:
						accessory.state = _state;
						accessory.dryContactService.getCharacteristic(Characteristic.ContactSensorState).getValue(null);
						break;
				}
			}
		}.bind(this));
	}

	onAUX(_address, _state) {
		this.devices.forEach(function (accessory) {
			if (accessory.address == _address && accessory.AUXService !== undefined) {
				accessory.state = _state;
				switch (accessory.type) {
					case 'Contact': accessory.AUXService.getCharacteristic(Characteristic.ContactSensorState).getValue(null);
						break;
					case 'Leak': accessory.AUXService.getCharacteristic(Characteristic.LeakDetected).getValue(null);
						break;
					case 'Motion': accessory.AUXService.getCharacteristic(Characteristic.MotionDetected).getValue(null);
						break;
					case 'Gas': accessory.AUXService.getCharacteristic(Characteristic.CarbonMonoxideDetected).getValue(null);
						break;
					default: accessory.AUXService.getCharacteristic(Characteristic.ContactSensorState).getValue(null);
						break;
				}
			}
		}.bind(this));
	}

	onDimmer(_address, _level) {
		var address = _address.split("/");
		if (address.length != 3) return "";
		var a = parseInt(address[1]), pl = parseInt(address[2]);

		if (pl != 0)
			this.devices.forEach(function (accessory) {
				if (accessory.address == _address && accessory.lightBulbService !== undefined) {
					accessory.power = (_level > 0) ? 1 : 0;
					accessory.bri = _level;
					accessory.lightBulbService.getCharacteristic(Characteristic.On).getValue(null);
					accessory.lightBulbService.getCharacteristic(Characteristic.Brightness).getValue(null);
				}
			}.bind(this));
		else
			if (a == 0)
				this.devices.forEach(function (accessory) {
					if (accessory.lightBulbService !== undefined && accessory.pul == false) {
						accessory.power = (_level > 0) ? 1 : 0;
						accessory.bri = _level;
						accessory.lightBulbService.getCharacteristic(Characteristic.On).getValue(null);
						accessory.lightBulbService.getCharacteristic(Characteristic.Brightness).getValue(null);
					}
				}.bind(this));
			else
				this.devices.forEach(function (accessory) {
					if (accessory.ambient == a && accessory.lightBulbService !== undefined && accessory.pul == false) {
						accessory.power = (_level > 0) ? 1 : 0;
						accessory.bri = _level;
						accessory.lightBulbService.getCharacteristic(Characteristic.On).getValue(null);
						accessory.lightBulbService.getCharacteristic(Characteristic.Brightness).getValue(null);
					}
				}.bind(this));
	}

	/* --- Group state sync (members) ------------------------------------- */
	/* Triggered when a group command is seen on the bus. Updates every device
	 * that is a member of the group (via its "groups" config array), as well as
	 * any MHGroup controller of that group. */
	onGroupRelay(_group, _onoff) {
		this.devices.forEach(function (accessory) {
			if (!deviceInGroup(accessory, _group)) return;
			if (accessory.lightBulbService !== undefined) {
				accessory.power = _onoff;
				accessory.bri = _onoff * 100;
				accessory.lightBulbService.getCharacteristic(Characteristic.On).getValue(null);
			}
			if (accessory.OutletService !== undefined) {
				accessory.power = _onoff;
				accessory.OutletService.getCharacteristic(Characteristic.On).getValue(null);
			}
		}.bind(this));
	}

	onGroupDimmer(_group, _level) {
		this.devices.forEach(function (accessory) {
			if (!deviceInGroup(accessory, _group)) return;
			if (accessory.lightBulbService !== undefined) {
				accessory.power = (_level > 0) ? 1 : 0;
				accessory.bri = _level;
				accessory.lightBulbService.getCharacteristic(Characteristic.On).getValue(null);
				if (accessory.lightBulbService.testCharacteristic(Characteristic.Brightness))
					accessory.lightBulbService.getCharacteristic(Characteristic.Brightness).getValue(null);
			}
		}.bind(this));
	}

	onGroupBlind(_group, _value) {
		this.devices.forEach(function (accessory) {
			if (!deviceInGroup(accessory, _group)) return;
			/* Only member blinds that track position (MHBlind); the MHGroup
			 * controller manages its own optimistic state. */
			if (accessory.windowCoveringService === undefined || typeof accessory.evaluatePosition !== 'function') return;
			switch (_value) {
				case 0:
					accessory.state = Characteristic.PositionState.STOPPED;
					accessory.evaluatePosition();
					clearInterval(accessory.updateTimer);
					break;
				case 1:
					accessory.state = accessory.invert ? Characteristic.PositionState.DECREASING : Characteristic.PositionState.INCREASING;
					accessory.updateTimer = setInterval(function () {
						accessory.evaluatePosition();
						accessory.windowCoveringService.getCharacteristic(Characteristic.CurrentPosition).getValue(null);
					}.bind(accessory), 500);
					break;
				case 2:
					accessory.state = accessory.invert ? Characteristic.PositionState.INCREASING : Characteristic.PositionState.DECREASING;
					accessory.updateTimer = setInterval(function () {
						accessory.evaluatePosition();
						accessory.windowCoveringService.getCharacteristic(Characteristic.CurrentPosition).getValue(null);
					}.bind(accessory), 500);
					break;
			}
			accessory.windowCoveringService.getCharacteristic(Characteristic.PositionState).getValue(null);
			accessory.windowCoveringService.getCharacteristic(Characteristic.CurrentPosition).getValue(null);
			accessory.windowCoveringService.getCharacteristic(Characteristic.TargetPosition).getValue(null);
		}.bind(this));
	}

	onPowerMeter(_value) {
		this.devices.forEach(function (accessory) {
			if (accessory.powerMeterService !== undefined) {
				accessory.value = _value;
			}
		}.bind(this));
	}

	onAlarm(_state) {
		this.devices.forEach(function (accessory) {
			if (accessory.alarmService !== undefined) {
				if (_state == 3) {
					accessory.active = false;
					accessory.triggered = false;
				}
				else
					if (_state == 1)
						accessory.active = true;
				if (_state == 4)
					accessory.triggered = true;
				if ((accessory.active == true && _state != 1)) {
					accessory.state = _state;
					accessory.alarmService.getCharacteristic(Characteristic.SecuritySystemCurrentState).getValue(null);
				}
				if ((accessory.active == false && _state != 4)) {
					accessory.state = _state;
					accessory.alarmService.getCharacteristic(Characteristic.SecuritySystemCurrentState).getValue(null);
				}

				if (_state != 4) {
					accessory.target = _state;
					accessory.alarmService.getCharacteristic(Characteristic.SecuritySystemTargetState).getValue(null);
				}
			}
		}.bind(this));
	}

	onAlarmFault(_state) {
		this.devices.forEach(function (accessory) {
			if (accessory.alarmService !== undefined) {
				accessory.fault = _state;
				accessory.alarmService.getCharacteristic(Characteristic.StatusFault).getValue(null);
			}
		}.bind(this));

	}

	onAlarmTampered(_state) {
		this.devices.forEach(function (accessory) {
			if (accessory.alarmService !== undefined) {
				accessory.tampered = _state;
				accessory.alarmService.getCharacteristic(Characteristic.StatusTampered).getValue(null);
			}
		}.bind(this));

	}

	onZoneActive(_zone, _state) {
		this.devices.forEach(function (accessory) {
			if (accessory.alarmService !== undefined) {
				accessory.zone[_zone] = _state;
				if (accessory.zone[0] == true &&
					accessory.zone[1] == true &&
					accessory.zone[2] == true &&
					accessory.zone[3] == true &&
					accessory.zone[4] == false &&
					accessory.zone[5] == false &&
					accessory.zone[6] == false &&
					accessory.zone[7] == false &&
					accessory.active == true &&
					accessory.triggered == false) {
					accessory.state = Characteristic.SecuritySystemCurrentState.AWAY_ARM;
					accessory.target = Characteristic.SecuritySystemTargetState.AWAY_ARM;
					accessory.alarmService.getCharacteristic(Characteristic.SecuritySystemCurrentState).getValue(null);
					accessory.alarmService.getCharacteristic(Characteristic.SecuritySystemTargetState).getValue(null);
				}

				else
					if (accessory.zone[0] == true &&
						accessory.zone[1] == false &&
						accessory.zone[2] == true &&
						accessory.zone[3] == false &&
						accessory.zone[4] == false &&
						accessory.zone[5] == false &&
						accessory.zone[6] == false &&
						accessory.zone[7] == false &&
						accessory.active == true &&
						accessory.triggered == false) {
						accessory.state = Characteristic.SecuritySystemCurrentState.NIGHT_ARM;
						accessory.target = Characteristic.SecuritySystemTargetState.NIGHT_ARM;
						accessory.alarmService.getCharacteristic(Characteristic.SecuritySystemCurrentState).getValue(null);
						accessory.alarmService.getCharacteristic(Characteristic.SecuritySystemTargetState).getValue(null);
					}
					else
						if (accessory.active == true && accessory.triggered == false) {
							accessory.state = Characteristic.SecuritySystemCurrentState.STAY_ARM;
							accessory.target = Characteristic.SecuritySystemTargetState.STAY_ARM;
							accessory.alarmService.getCharacteristic(Characteristic.SecuritySystemCurrentState).getValue(null);
							accessory.alarmService.getCharacteristic(Characteristic.SecuritySystemTargetState).getValue(null);
						}
			}
		}.bind(this));
	}

	onAlarmLowBattery(_state) {
		this.devices.forEach(function (accessory) {
			if (accessory.alarmBatteryService !== undefined) {
				accessory.lowbattery = _state;
				if (_state == 0)
					accessory.batterylevel = 100;
				else
					accessory.batterylevel = 0;
				accessory.alarmBatteryService.getCharacteristic(Characteristic.StatusLowBattery).getValue(null);
				accessory.alarmBatteryService.getCharacteristic(Characteristic.BatteryLevel).getValue(null);
			}
		}.bind(this));

	}

	onAlarmNetwork(_state) {
		this.devices.forEach(function (accessory) {
			if (accessory.alarmBatteryService !== undefined) {
				accessory.batterycharging = _state;
			accessory.alarmBatteryService.getCharacteristic(Characteristic.ChargingState).getValue(null);
			}
		}.bind(this));

	}


	onControlledLoad(_address, _value) {
		this.devices.forEach(function (accessory) {
			if (accessory.controlledLoad !== undefined) {
				if (accessory.address == _address) {
					switch (_value) {
						case 0:
							accessory.enabled = false;
							accessory.controlledLoad.getCharacteristic(Characteristic.OutletInUse).getValue(null);
							break;
						case 1:
							accessory.enabled = true;
							accessory.controlledLoad.getCharacteristic(Characteristic.OutletInUse).getValue(null);
							break;
						case 2:
							accessory.forced = 1;
							accessory.controlledLoad.getCharacteristic(Characteristic.Active).getValue(null);
							break;
						case 3:
							accessory.forced = 0;
							accessory.controlledLoad.getCharacteristic(Characteristic.Active).getValue(null);
							break;
					}
				}
			}
		}.bind(this));
	}

	onSimpleBlind(_address, _value) {
		var address = _address.split("/");
		if (address.length != 3) return "";
		var a = parseInt(address[1]), pl = parseInt(address[2]);

		if (pl != 0)
			this.devices.forEach(function (accessory) {
				if (accessory.address == _address && accessory.windowCoveringService !== undefined) {
					switch (_value) {
						case 0:
							accessory.state = Characteristic.PositionState.STOPPED;
							accessory.evaluatePosition();
							clearInterval(accessory.updateTimer);
							break;
						case 1:
							if (accessory.invert == false)
								accessory.state = Characteristic.PositionState.INCREASING;
							else
								accessory.state = Characteristic.PositionState.DECREASING;
							accessory.updateTimer = setInterval(function () {
								accessory.evaluatePosition();
								accessory.windowCoveringService.getCharacteristic(Characteristic.CurrentPosition).getValue(null);
							}.bind(accessory), 500);
							break;
						case 2:
							if (accessory.invert == false)
								accessory.state = Characteristic.PositionState.DECREASING;
							else
								accessory.state = Characteristic.PositionState.INCREASING;
							accessory.updateTimer = setInterval(function () {
								accessory.evaluatePosition();
								accessory.windowCoveringService.getCharacteristic(Characteristic.CurrentPosition).getValue(null);
							}.bind(accessory), 500);
							break;
					}
					accessory.windowCoveringService.getCharacteristic(Characteristic.PositionState).getValue(null);
					accessory.windowCoveringService.getCharacteristic(Characteristic.CurrentPosition).getValue(null);
					accessory.windowCoveringService.getCharacteristic(Characteristic.TargetPosition).getValue(null);
				}
			}.bind(this));
		else
			if (a == 0)
				this.devices.forEach(function (accessory) {
					if (accessory.windowCoveringService !== undefined && accessory.pul == false) {
						switch (_value) {
							case 0:
								accessory.state = Characteristic.PositionState.STOPPED;
								accessory.evaluatePosition();
								clearInterval(accessory.updateTimer);
								break;
							case 1:
								if (accessory.invert == false)
									accessory.state = Characteristic.PositionState.INCREASING;
								else
									accessory.state = Characteristic.PositionState.DECREASING;
								accessory.updateTimer = setInterval(function () {
									accessory.evaluatePosition();
									accessory.windowCoveringService.getCharacteristic(Characteristic.CurrentPosition).getValue(null);
								}.bind(accessory), 500);
								break;
							case 2:
								if (accessory.invert == false)
									accessory.state = Characteristic.PositionState.DECREASING;
								else
									accessory.state = Characteristic.PositionState.INCREASING;
								accessory.updateTimer = setInterval(function () {
									accessory.evaluatePosition();
									accessory.windowCoveringService.getCharacteristic(Characteristic.CurrentPosition).getValue(null);
								}.bind(accessory), 500);
								break;
						}
						accessory.windowCoveringService.getCharacteristic(Characteristic.PositionState).getValue(null);
						accessory.windowCoveringService.getCharacteristic(Characteristic.CurrentPosition).getValue(null);
						accessory.windowCoveringService.getCharacteristic(Characteristic.TargetPosition).getValue(null);
					}
				}.bind(this));
			else
				this.devices.forEach(function (accessory) {
					if (accessory.ambient == a && accessory.windowCoveringService !== undefined && accessory.pul == false) {
						switch (_value) {
							case 0:
								accessory.state = Characteristic.PositionState.STOPPED;
								accessory.evaluatePosition();
								clearInterval(accessory.updateTimer);
								break;
							case 1:
								if (accessory.invert == false)
									accessory.state = Characteristic.PositionState.INCREASING;
								else
									accessory.state = Characteristic.PositionState.DECREASING;
								accessory.updateTimer = setInterval(function () {
									accessory.evaluatePosition();
									accessory.windowCoveringService.getCharacteristic(Characteristic.CurrentPosition).getValue(null);
								}.bind(accessory), 500);
								break;
							case 2:
								if (accessory.invert == false)
									accessory.state = Characteristic.PositionState.DECREASING;
								else
									accessory.state = Characteristic.PositionState.INCREASING;
								accessory.updateTimer = setInterval(function () {
									accessory.evaluatePosition();
									accessory.windowCoveringService.getCharacteristic(Characteristic.CurrentPosition).getValue(null);
								}.bind(accessory), 500);
								break;
						}
						accessory.windowCoveringService.getCharacteristic(Characteristic.PositionState).getValue(null);
						accessory.windowCoveringService.getCharacteristic(Characteristic.CurrentPosition).getValue(null);
						accessory.windowCoveringService.getCharacteristic(Characteristic.TargetPosition).getValue(null);
					}
				}.bind(this));
	}

	onAdvancedBlind(_address, _action, _position) {
		this.devices.forEach(function (accessory) {
			if (accessory.address == _address && accessory.windowCoveringPlusService !== undefined) {
				if (_action == "STOP") {
					accessory.currentPosition = accessory.targetPosition = _position;
					accessory.windowCoveringPlusService.getCharacteristic(Characteristic.CurrentPosition).getValue(null);
					accessory.windowCoveringPlusService.getCharacteristic(Characteristic.TargetPosition).getValue(null);
					accessory.state = Characteristic.PositionState.STOPPED;
					accessory.windowCoveringPlusService.getCharacteristic(Characteristic.PositionState).getValue(null);
				} else if (_action == "UP") {
					accessory.currentPosition = _position;
					accessory.windowCoveringPlusService.getCharacteristic(Characteristic.TargetPosition).getValue(null);

					accessory.state = Characteristic.PositionState.INCREASING;
					accessory.windowCoveringPlusService.getCharacteristic(Characteristic.PositionState).getValue(null);
				} else if (_action == "DOWN") {
					accessory.currentPosition = _position;
					accessory.windowCoveringPlusService.getCharacteristic(Characteristic.TargetPosition).getValue(null);

					accessory.state = Characteristic.PositionState.DECREASING;
					accessory.windowCoveringPlusService.getCharacteristic(Characteristic.PositionState).getValue(null);
				}
			}
		}.bind(this));
	}

	onThermostat(_address, _measure, _level) {
		this.devices.forEach(function (accessory) {
			if (accessory.address == _address && accessory.thermostatService !== undefined) {
				if (_measure == "AMBIENT") {
					accessory.ambient = _level;
					accessory.thermostatService.getCharacteristic(Characteristic.CurrentTemperature).getValue(null);
				}
				if (_measure == "SETPOINT") {
					accessory.setpoint = _level;
					accessory.thermostatService.getCharacteristic(Characteristic.TargetTemperature).getValue(null);
					accessory.thermostatService.getCharacteristic(Characteristic.TargetHeatingCoolingState).getValue(null);
				}
				if (_measure == "HEATING") {
					if (_level == true) {
						accessory.state = Characteristic.CurrentHeatingCoolingState.HEAT;
					} else {
						if (accessory.state != Characteristic.CurrentHeatingCoolingState.COOL)
							accessory.state = Characteristic.CurrentHeatingCoolingState.OFF;
					}
					accessory.thermostatService.getCharacteristic(Characteristic.CurrentHeatingCoolingState).getValue(null);
					accessory.thermostatService.getCharacteristic(Characteristic.TargetHeatingCoolingState).getValue(null);
				}
				if (_measure == "COOLING") {
					if (_level == true) {
						accessory.state = Characteristic.CurrentHeatingCoolingState.COOL;
					} else {
						if (accessory.state != Characteristic.CurrentHeatingCoolingState.HEAT)
							accessory.state = Characteristic.CurrentHeatingCoolingState.OFF;
					}
					accessory.thermostatService.getCharacteristic(Characteristic.CurrentHeatingCoolingState).getValue(null);
					accessory.thermostatService.getCharacteristic(Characteristic.TargetHeatingCoolingState).getValue(null);
				}
			}
		}.bind(this));
	}

	onThermometer(_address, _measure, _level) {
		this.devices.forEach(function (accessory) {
			if (accessory.address == _address && accessory.thermometerService !== undefined) {
				if (_measure == "AMBIENT") {
					accessory.ambient = _level;
					accessory.thermometerService.getCharacteristic(Characteristic.CurrentTemperature).getValue(null);
				}
			}
		}.bind(this));
	}

}

class MHRelay {
	constructor(log, config) {
		this.config = config || {};
		this.mh = config.parent.controller;
		this.name = config.name;
		this.address = config.address;
		this.groups = config.groups || []; 		/* TODO */
		this.pul = config.pul || false;
		this.displayName = config.name;
		this.UUID = UUIDGen.generate(sprintf("relay-%s", config.address));
		this.log = log;
		this.power = false;
		this.bri = 100;
		this.sat = 0;
		this.hue = 0;
		this.log.info(sprintf("LegrandMyHome::MHRelay create object: %s", this.address));
		this.mh.addLightBusDevice(this.address);

		var address = this.address.split("/");
		this.bus = parseInt(address[0]);
		this.ambient = parseInt(address[1]);
		this.pl = parseInt(address[2]);
	}

	getServices() {
		var service = new Service.AccessoryInformation();
		service.setCharacteristic(Characteristic.Name, this.name)
			.setCharacteristic(Characteristic.Manufacturer, "Simone Tisa")
			.setCharacteristic(Characteristic.Model, "Relay")
			.setCharacteristic(Characteristic.FirmwareRevision, version)
			.setCharacteristic(Characteristic.SerialNumber, "Address " + this.address);

		switch (this.config.accessory) {
			case 'MHOutlet':
				this.lightBulbService = new Service.Outlet(this.name);
				break;
			default:
				this.lightBulbService = new Service.Lightbulb(this.name);
				break;
		}


		this.lightBulbService.getCharacteristic(Characteristic.On)
			.on('set', (level, callback) => {
				this.log.debug(sprintf("setPower %s = %s", this.address, level));
				this.power = (level > 0);
				if (this.power && this.bri == 0) {
					this.bri = 100;
				}

				/* Custom frame support */
				if (this.power && this.config.frame_on != null) {
					this.mh.send(this.config.frame_on);
				} else if (!this.power && this.config.frame_off != null) {
					this.mh.send(this.config.frame_off);
				} else {
					this.mh.relayCommand(this.address, this.power);
				}
				callback(null);
			})
			.on('get', (callback) => {
				this.log.debug(sprintf("getPower %s = %s", this.address, this.power));
				callback(null, this.power);
			});

		return [service, this.lightBulbService];
	}
}

class MHTimedRelay {
	constructor(log, config) {
		this.config = config || {};
		this.mh = config.parent.controller;
		this.name = config.name;
		this.address = config.address;
		this.groups = config.groups || []; 		/* TODO */
		this.pul = config.pul || false;
		this.displayName = config.name;
		this.UUID = UUIDGen.generate(sprintf("timedrelay-%s", config.address));
		this.log = log;
		this.power = false;
		this.timer = configSeconds(this, 'timer', 1);
		this.log.info(sprintf("LegrandMyHome::MHTimedRelay create object: %s", this.address));
		this.mh.addLightBusDevice(this.address);

		var address = this.address.split("/");
		this.bus = parseInt(address[0]);
		this.ambient = parseInt(address[1]);
		this.pl = parseInt(address[2]);
	}

	getServices() {
		var service = new Service.AccessoryInformation();
		service.setCharacteristic(Characteristic.Name, this.name)
			.setCharacteristic(Characteristic.Manufacturer, "Simone Tisa")
			.setCharacteristic(Characteristic.Model, "TimedRelay")
			.setCharacteristic(Characteristic.FirmwareRevision, version)
			.setCharacteristic(Characteristic.SerialNumber, "Address " + this.address);


		this.OutletService = new Service.Outlet(this.name);
		this.OutletService.addCharacteristic(Characteristic.LockManagementAutoSecurityTimeout);
		this.OutletService.getCharacteristic(Characteristic.LockManagementAutoSecurityTimeout)
			.setProps({
				format: Formats.UINT32,
				unit: Units.SECONDS,
				maxValue: 3540,
				minValue: 0,
				minStep: 60,
				perms: [PERM_READ, PERM_WRITE, PERM_NOTIFY]
			});
		this.OutletService.getCharacteristic(Characteristic.On)
			.on('set', (_value, callback) => {
				//this.log.debug(sprintf("setPower %s = %s",this.address, level));
				this.power = _value;

				/* Custom frame support */
				if (this.power && this.timer != 0) {
					this.mh.relayTimedOn(this.address, this.timer / 3600, this.timer / 60, this.timer % 60);
				}
				else {
					this.mh.relayCommand(this.address, this.power);
				}
				callback(null);
			})
			.on('get', (callback) => {
				this.log.debug(sprintf("getPower %s = %s", this.address, this.power));
				callback(null, this.power);
			});
		this.OutletService.getCharacteristic(Characteristic.LockManagementAutoSecurityTimeout)
			.on('set', (time, callback) => {
				this.timer = time;
				callback(null);
			})
			.on('get', (callback) => {
				this.log.debug(sprintf("getPower %s = %s", this.address, this.power));
				callback(null, this.timer);
			});


		return [service, this.OutletService];
	}
}

class MHRain {
	constructor(log, config) {
		this.config = config || {};
		this.mh = config.parent.controller;
		this.name = config.name;
		this.address = config.address;
		this.groups = config.groups || []; 		/* TODO */
		this.pul = config.pul || false;
		this.displayName = config.name;
		this.UUID = UUIDGen.generate(sprintf("relay-%s", config.address));
		this.log = log;
		this.power = 0;
		this.log.info(sprintf("LegrandMyHome::MHRain create object: %s", this.address));
		this.mh.addLightBusDevice(this.address);

		var address = this.address.split("/");
		this.bus = parseInt(address[0]);
		this.ambient = parseInt(address[1]);
		this.pl = parseInt(address[2]);
	}

	getServices() {
		var service = new Service.AccessoryInformation();
		service.setCharacteristic(Characteristic.Name, this.name)
			.setCharacteristic(Characteristic.Manufacturer, "Simone Tisa")
			.setCharacteristic(Characteristic.Model, "Relay")
			.setCharacteristic(Characteristic.FirmwareRevision, version)
			.setCharacteristic(Characteristic.SerialNumber, "Address " + this.address);


		this.rainService = new LegrandMyHome.RainSensorService(this.name);
		this.rainService.getCharacteristic(Characteristic.CurrentRelativeHumidity)
			.on('get', (callback) => {
				//this.log.debug(sprintf("getPower %s = %s",this.address, this.power));
				callback(null, 100 - this.power * 100);
			});

		return [service, this.rainService];
	}
}

class MHBlind {
	constructor(log, config) {
		this.config = config || {};
		this.mh = config.parent.controller;
		this.name = config.name;
		this.address = config.address;
		this.groups = config.groups || []; 		/* TODO */
		this.pul = config.pul || false;
		this.displayName = config.name;
		this.time = configSeconds(this, 'time', 0);
		this.UUID = UUIDGen.generate(sprintf("blind-%s", config.address));
		this.log = log;
		this.invert = config.invert || false;

		this.runningStartTime = -1;
		this.startPosition = 0;
		this.runningDirection = Characteristic.PositionState.STOPPED;
		this.state = Characteristic.PositionState.STOPPED;
		this.currentPosition = 0;
		this.targetPosition = 0;
		this.startDelayMs = config.startDelayMs || 0; /* Start delay of the automation and MH relay */
		this.timeAdjust = config.timeAdjust || 0; /* Percent error, F411 is a bit buggy */
		this.log.info(sprintf("LegrandMyHome::MHBlind create object: %s", this.address));

		var address = this.address.split("/");
		this.bus = parseInt(address[0]);
		this.ambient = parseInt(address[1]);
		this.pl = parseInt(address[2]);
		this.timer = 0;
		this.updateTimer = 0;
		this.travelTimeMs = -1;
	}

	evaluatePosition() {
		if (this.runningDirection == Characteristic.PositionState.STOPPED && this.state != Characteristic.PositionState.STOPPED) {
			this.runningStartTime = new Date();
			this.startPosition = this.currentPosition;
			this.runningDirection = this.state;
			this.log.debug(sprintf("Starting position is %d", this.currentPosition));
			/* Use the calculated travel time only if the target isn't the complete Up or Complete Down */
			if (this.travelTimeMs > 0) {
				clearTimeout(this.timer);
				this.timer = setTimeout(function () {
					this.mh.simpleBlindCommand(this.address, 0);
					this.log.debug(sprintf("setTargetPosition %s at %s done", this.address, this.targetPosition));
				}.bind(this), this.travelTimeMs);
			}
		} else {
			if (this.runningDirection != Characteristic.PositionState.STOPPED && this.state == Characteristic.PositionState.STOPPED) {
				if (this.runningDirection == Characteristic.PositionState.INCREASING) {
					this.currentPosition = Math.min(100, this.startPosition + (100 / (this.time * 1000) * (((new Date()) - this.runningStartTime + this.startDelayMs) * (1 + this.timeAdjust / 100))));
				}
				if (this.runningDirection == Characteristic.PositionState.DECREASING) {
					this.currentPosition = Math.max(0, this.startPosition - (100 / (this.time * 1000) * (((new Date()) - this.runningStartTime + this.startDelayMs) * (1 + this.timeAdjust / 100))));
				}
				this.runningDirection = this.state;
				this.targetPosition = this.currentPosition;
				this.runningStartTime = -1;
				this.travelTimeMs = -1;

				this.log.debug(sprintf("Ending position is %d", this.currentPosition));
			} else {
				if (this.runningDirection == Characteristic.PositionState.INCREASING) {
					this.currentPosition = Math.min(100, this.startPosition + (100 / (this.time * 1000) * (((new Date()) - this.runningStartTime + this.startDelayMs) * (1 + this.timeAdjust / 100))));
				}
				if (this.runningDirection == Characteristic.PositionState.DECREASING) {
					this.currentPosition = Math.max(0, this.startPosition - (100 / (this.time * 1000) * (((new Date()) - this.runningStartTime + this.startDelayMs) * (1 + this.timeAdjust / 100))));
				}
			}
		}
	}

	/* Calc the needed time to go from Max to Min */
	evaluateTravelTimeMs(from, to) {
		if (this.time == 0) return -1;
		return ((this.time * 1000) / 100 * Math.abs(from - to));
	}

	getServices() {
		var service = new Service.AccessoryInformation();
		service.setCharacteristic(Characteristic.Name, this.name)
			.setCharacteristic(Characteristic.Manufacturer, "Simone Tisa")
			.setCharacteristic(Characteristic.Model, "Blind")
			.setCharacteristic(Characteristic.FirmwareRevision, version)
			.setCharacteristic(Characteristic.SerialNumber, "Address " + this.address);

		this.windowCoveringService = new Service.WindowCovering(this.name);

		this.windowCoveringService.getCharacteristic(Characteristic.PositionState)
			.on('get', (callback) => {
				this.log.debug(sprintf("getPositionState %s = %s", this.address, this.state));
				callback(null, this.state);
			});

		this.windowCoveringService.getCharacteristic(Characteristic.CurrentPosition)
			.on('get', (callback) => {
				this.log.debug(sprintf("getCurrentPosition %s = %s", this.address, this.currentPosition));
				callback(null, this.currentPosition);
			});

		this.windowCoveringService.getCharacteristic(Characteristic.TargetPosition)
			.on('set', (value, callback) => {
				this.targetPosition = value;
				this.log.debug(sprintf("setTargetPosition %s = %s", this.address, this.targetPosition));


				if (this.invert == false)
					if (value > this.currentPosition && this.state != Characteristic.PositionState.INCREASING) {
						this.mh.simpleBlindCommand(this.address, 1);
					} else if (value < this.currentPosition && this.state != Characteristic.PositionState.DECREASING) {
						this.mh.simpleBlindCommand(this.address, 2);
					} else {
						this.mh.simpleBlindCommand(this.address, 0);
					}
				else
					if (value > this.currentPosition && this.state != Characteristic.PositionState.INCREASING) {
						this.mh.simpleBlindCommand(this.address, 2);
					} else if (value < this.currentPosition && this.state != Characteristic.PositionState.DECREASING) {
						this.mh.simpleBlindCommand(this.address, 1);
					} else {
						this.mh.simpleBlindCommand(this.address, 0);
					}

				/* Use the calculated travel time only if the target isn't the complete Up or Complete Down */
				if (this.targetPosition > 0 && this.targetPosition < 100 && this.currentPosition != this.targetPosition)
					this.travelTimeMs = this.evaluateTravelTimeMs(this.currentPosition, this.targetPosition);
				else
					this.travelTimeMs = -1;

				callback(null);
			})
			.on('get', (callback) => {
				this.log.debug(sprintf("getTargetPosition %s = %s", this.address, this.targetPosition));
				callback(null, this.targetPosition);
			});

		return [service, this.windowCoveringService];
	}
}

class MHBlindAdvanced {
	constructor(log, config) {
		this.config = config || {};
		this.mh = config.parent.controller;
		this.name = config.name;
		this.address = config.address;
		this.groups = config.groups || []; 		/* TODO */
		this.pul = false; 						/* TODO */
		this.displayName = config.name;
		//this.time = configSeconds(this, 'time', 0);
		this.UUID = UUIDGen.generate(sprintf("blindplus-%s", config.address));
		this.log = log;

		this.state = Characteristic.PositionState.STOPPED;
		this.currentPosition = 0;
		this.targetPosition = 0;
		this.log.info(sprintf("LegrandMyHome::MHBlindAdvanced create object: %s", this.address));
	}

	getServices() {
		var service = new Service.AccessoryInformation();
		service.setCharacteristic(Characteristic.Name, this.name)
			.setCharacteristic(Characteristic.Manufacturer, "Simone Tisa")
			.setCharacteristic(Characteristic.Model, "Advanced Blind")
			.setCharacteristic(Characteristic.FirmwareRevision, version)
			.setCharacteristic(Characteristic.SerialNumber, "Address " + this.address);

		this.windowCoveringPlusService = new Service.WindowCovering(this.name);

		this.windowCoveringPlusService.getCharacteristic(Characteristic.PositionState)
			.on('get', (callback) => {
				this.log.debug(sprintf("getPositionState %s = %s", this.address, this.state));
				callback(null, this.state);
			});

		this.windowCoveringPlusService.getCharacteristic(Characteristic.CurrentPosition)
			.on('get', (callback) => {
				this.log.debug(sprintf("getCurrentPosition %s = %s", this.address, this.state));
				callback(null, this.currentPosition);
			});

		this.windowCoveringPlusService.getCharacteristic(Characteristic.TargetPosition)
			.on('set', (value, callback) => {
				this.targetPosition = value;
				if (this.targetPosition == this.currentPosition) {
					this.state = Characteristic.PositionState.STOPPED;
				} else if (this.targetPosition > this.currentPosition) {
					this.state = Characteristic.PositionState.INCREASING;
				} else {
					this.state = Characteristic.PositionState.DECREASING;
				}
				this.mh.advancedBlindCommand(this.address, this.targetPosition);
				this.windowCoveringPlusService.getCharacteristic(Characteristic.PositionState).getValue(null);
				callback(null);
			})
			.on('get', (callback) => {
				this.log.debug(sprintf("getTargetPosition %s = %s", this.address, this.targetPosition));
				callback(null, this.targetPosition);
			});

		return [service, this.windowCoveringPlusService];
	}
}

class MHDimmer {
	constructor(log, config) {
		this.config = config || {};
		this.mh = config.parent.controller;
		this.name = config.name;
		this.address = config.address;
		this.groups = config.groups || []; 		/* TODO */
		this.pul = config.pul || false;
		this.displayName = config.name;
		this.UUID = UUIDGen.generate(sprintf("dimmer-%s", config.address));
		this.log = log;

		this.power = false;
		this.bri = 100;
		this.sat = 0;
		this.hue = 0;
		this.log.info(sprintf("LegrandMyHome::MHRelay create object: %s", this.address));

		var address = this.address.split("/");
		this.bus = parseInt(address[0]);
		this.ambient = parseInt(address[1]);
		this.pl = parseInt(address[2]);
	}

	getServices() {
		var service = new Service.AccessoryInformation();
		service.setCharacteristic(Characteristic.Name, this.name)
			.setCharacteristic(Characteristic.Manufacturer, "Simone Tisa")
			.setCharacteristic(Characteristic.Model, "Dimmer")
			.setCharacteristic(Characteristic.FirmwareRevision, version)
			.setCharacteristic(Characteristic.SerialNumber, "Address " + this.address);

		this.lightBulbService = new Service.Lightbulb(this.name);

		this.lightBulbService.getCharacteristic(Characteristic.On)
			.on('set', (level, callback) => {
				this.log.debug(sprintf("setPower %s = %s", this.address, level));
				this.power = (level > 0);
				if (this.power && this.bri == 0) {
					this.bri = 100;
				}
				this.mh.relayCommand(this.address, this.power);
				callback(null);
			})
			.on('get', (callback) => {
				this.log.debug(sprintf("getPower %s = %s", this.address, this.power));
				callback(null, this.power);
			});

		this.lightBulbService.getCharacteristic(Characteristic.Brightness)
			.on('set', (level, callback) => {
				this.log.debug(sprintf("setBrightness %s = %d", this.address, level));
				this.bri = parseInt(level);
				this.power = (this.bri > 0);
				this.mh.dimmerCommand(this.address, this.bri);
				callback(null);
			})
			.on('get', (callback) => {
				this.log.debug(sprintf("getBrightness %s = %d", this.address, this.bri));
				callback(null, this.bri);
			});
		return [service, this.lightBulbService];
	}
}


class MHThermostat {
	constructor(log, config) {
		this.config = config || {};
		this.mh = config.parent.controller;
		this.name = config.name;
		this.address = config.address;
		this.displayName = config.name;
		this.UUID = UUIDGen.generate(sprintf("thermostat-%s", config.address));
		this.log = log;

		this.ambient = 0;
		this.setpoint = 20;
		this.mode = -1;
		this.state = Characteristic.TargetHeatingCoolingState.OFF;
		this.log.info(sprintf("LegrandMyHome::MHThermostat create object: %s", this.address));
	}

	getServices() {
		var service = new Service.AccessoryInformation();
		service.setCharacteristic(Characteristic.Name, this.name)
			.setCharacteristic(Characteristic.Manufacturer, "Simone Tisa")
			.setCharacteristic(Characteristic.Model, "Thermostat")
			.setCharacteristic(Characteristic.FirmwareRevision, version)
			.setCharacteristic(Characteristic.SerialNumber, "Address " + this.address);

		this.thermostatService = new Service.Thermostat(this.name);
		this.thermostatService.getCharacteristic(Characteristic.CurrentTemperature).setProps({ minValue: -50, minStep: 0.1, maxValue: 50 })
			.on('get', (callback) => {
				this.log.debug(sprintf("getCurrentTemperature %s = %s", this.address, this.ambient));
				callback(null, this.ambient);
			});

		this.thermostatService.getCharacteristic(Characteristic.CurrentHeatingCoolingState)
			.on('get', (callback) => {
				this.log.debug(sprintf("getCurrentHeatingCoolingState %s = %s", this.address, this.state));
				callback(null, this.state);
			}).on('set', (value, callback) => {
				callback(null);
			});

		this.thermostatService.getCharacteristic(Characteristic.TargetHeatingCoolingState)
			.on('get', (callback) => {
				this.log.debug(sprintf("getTargetHeatingCoolingState %s = %s", this.address, this.state));
				if (parseInt(this.setpoint, 10) > parseInt(this.ambient, 10)) {
					callback(null, Characteristic.TargetHeatingCoolingState.HEAT);
				} else if (parseInt(this.setpoint, 10) < parseInt(this.ambient, 10)) {
					callback(null, Characteristic.TargetHeatingCoolingState.COOL);
				} else {
					callback(null, Characteristic.TargetHeatingCoolingState.OFF);
				}
			}).on('set', (value, callback) => {
				this.state = value;
				this.log.debug(sprintf("setTargetHeatingCoolingState %s = %s", this.address, this.state));
				callback(null);
			});

		this.thermostatService.getCharacteristic(Characteristic.TargetTemperature).setProps({ minValue: 15, minStep: 0.5, maxValue: 40 })
			.on('set', (value, callback) => {
				this.log.debug(sprintf("setCurrentSetpoint %s = %s", this.address, value));
				this.mh.setSetPoint(this.address, value);
				callback(null);
			}).on('get', (callback) => {
				this.log.debug(sprintf("getCurrentSetpoint %s = %s", this.address, this.setpoint));
				callback(null, this.setpoint);
			});

		this.thermostatService.getCharacteristic(Characteristic.TemperatureDisplayUnits)
			.on('set', (value, callback) => {
				callback(null);
			}).on('get', (callback) => {
				this.log.debug(sprintf("getTemperatureDisplayUnits %s = %s", this.address, this.ambient));
				callback(null, Characteristic.TemperatureDisplayUnits.CELSIUS);
			});

		return [service, this.thermostatService];
	}
}

class MHThermometer {
	constructor(log, config) {
		this.config = config || {};
		this.mh = config.parent.controller;
		this.name = config.name;
		this.address = config.address;
		this.displayName = config.name;
		this.UUID = UUIDGen.generate(sprintf("thermometer-%s", config.address));
		this.log = log;

		this.ambient = -1;
		this.log.info(sprintf("LegrandMyHome::MHThermometer create object: %s", this.address));
	}

	getServices() {
		var service = new Service.AccessoryInformation();
		service.setCharacteristic(Characteristic.Name, this.name)
			.setCharacteristic(Characteristic.Manufacturer, "Simone Tisa")
			.setCharacteristic(Characteristic.Model, "Thermometer")
			.setCharacteristic(Characteristic.FirmwareRevision, version)
			.setCharacteristic(Characteristic.SerialNumber, "Address " + this.address);

		this.thermometerService = new Service.TemperatureSensor(this.name);
		this.thermometerService.getCharacteristic(Characteristic.CurrentTemperature).setProps({ minValue: -50, minStep: 0.1, maxValue: 50 })
			.on('get', (callback) => {
				this.log.debug(sprintf("getCurrentTemperature %s = %s", this.address, this.ambient));
				callback(null, this.ambient);
			});

		return [service, this.thermometerService];
	}
}

class MHPowerMeter {
	constructor(log, config) {
		this.config = config || {};
		this.mh = config.parent.controller;
		this.name = config.name;
		this.displayName = config.name;
		this.UUID = UUIDGen.generate(sprintf("powermeter-%s", config.address));
		this.log = log;
		this.refresh = configSeconds(this, 'refresh', 15);
		this.intPower = 0;
		this.acquiredSamples = 0;
		this.lastReset = 0;
		this.value = 0;
		this.totalenergy = 0;
		this.totalenergytemp = 0;
		this.ExtraPersistedData = {};
		this.log.info(sprintf("LegrandMyHome::MHPowerMeter create object"));
		correctingInterval.setCorrectingInterval(function () {
			// La minuterie démarre avant que Homebridge construise les services.
			if (!this.powerLoggingService || !this.powerMeterService) return;
			try {
				this.updatePower();
			} catch (e) {
				this.log.error("MHPowerMeter \"" + this.name + "\" : " + (e && e.message ? e.message : e));
			}
		}.bind(this), this.refresh * 1000);
	}

	updatePower() {
		{
			if (this.powerLoggingService.isHistoryLoaded()) {
				this.ExtraPersistedData = this.powerLoggingService.getExtraPersistedData();
				if (this.ExtraPersistedData != undefined) {
					this.totalenergy = this.ExtraPersistedData.totalenergy + this.totalenergytemp + this.value * this.refresh / 3600 / 1000;
					this.powerLoggingService.setExtraPersistedData({ totalenergy: this.totalenergy, lastReset: this.ExtraPersistedData.lastReset });
				}
				else {
					this.totalenergy = this.totalenergytemp + this.value * this.refresh / 3600 / 1000;
					this.powerLoggingService.setExtraPersistedData({ totalenergy: this.totalenergy, lastReset: 0 });
				}
				this.totalenergytemp = 0;

			}
			else {
				this.totalenergytemp = this.totalenergytemp + this.value * this.refresh / 3600 / 1000;
				this.totalenergy = this.totalenergytemp;
			}
			this.powerMeterService.getCharacteristic(LegrandMyHome.CurrentPowerConsumption).getValue(null);
			this.powerMeterService.getCharacteristic(LegrandMyHome.TotalConsumption).getValue(null);
			this.powerLoggingService.addEntry({ time: moment().unix(), power: this.value });
			this.mh.getPower();
		}
	}

	identify(callback) {
		this.log("Identify requested!");
		callback(); // success
	}

	getServices() {
		var service = new Service.AccessoryInformation();

		service.setCharacteristic(Characteristic.Name, this.name)
			.setCharacteristic(Characteristic.Manufacturer, "Simone Tisa")
			.setCharacteristic(Characteristic.Model, "Power Meter")
			.setCharacteristic(Characteristic.FirmwareRevision, version)
			.setCharacteristic(Characteristic.SerialNumber, "Name-" + this.name);

		this.outlet  = new Service.Outlet(this.name + " dumb switch");

		this.powerMeterService = new LegrandMyHome.PowerMeterService(this.name);
		this.powerMeterService.getCharacteristic(LegrandMyHome.CurrentPowerConsumption)
			.on('get', (callback) => {
				this.log.debug(sprintf("getConsumptio = %s", this.value));
				callback(null, this.value);
			});
		this.powerMeterService.getCharacteristic(LegrandMyHome.TotalConsumption)
			.on('get', (callback) => {
				this.ExtraPersistedData = this.powerLoggingService.getExtraPersistedData();
				if (this.ExtraPersistedData != undefined)
					this.totalenergy = this.ExtraPersistedData.totalenergy;
				this.log.debug(sprintf("getConsumptio = %f", this.totalenergy));
				callback(null, this.totalenergy);
			});
		this.powerMeterService.getCharacteristic(LegrandMyHome.ResetTotal)
			.on('set', (value, callback) => {
				this.totalenergy = 0;
				this.lastReset = value;
				this.powerLoggingService.setExtraPersistedData({ totalenergy: this.totalenergy, lastReset: this.lastReset });
				callback(null);
			})
			.on('get', (callback) => {
				this.ExtraPersistedData = this.powerLoggingService.getExtraPersistedData();
				if (this.ExtraPersistedData != undefined)
					this.lastReset = this.ExtraPersistedData.lastReset;
				callback(null, this.lastReset);
			});

		this.powerLoggingService = new LegrandMyHome.FakeGatoHistoryService("energy", this, historyOptions(this));

		return [service, this.powerMeterService, this.powerLoggingService, this.outlet];
	}
}

class MHButton {
	constructor(log, config) {
		this.config = config || {};
		this.mh = config.parent.controller;
		this.name = config.name;
		this.address = config.address;
		this.displayName = config.name;
		this.UUID = UUIDGen.generate(sprintf("button-%s", config.address));
		this.log = log;

		this.value = 0;
		this.log.info(sprintf("LegrandMyHome::MHButton (CEN/CEN+) create object: %s", this.address));
	}

	getServices() {
		var service = new Service.AccessoryInformation();
		service.setCharacteristic(Characteristic.Name, this.name)
			.setCharacteristic(Characteristic.Manufacturer, "Simone Tisa")
			.setCharacteristic(Characteristic.Model, "CEN/CEN+")
			.setCharacteristic(Characteristic.FirmwareRevision, version)
			.setCharacteristic(Characteristic.SerialNumber, "Address " + this.address);

		this.statelessSwitch = new Service.Switch(this.name);
		this.statelessSwitch.getCharacteristic(Characteristic.On)
			.on('set', (value, callback) => {
				this.log.debug(sprintf("setOn %s = %s", this.address, value));
				callback(null);
			})
			.on('get', (callback) => {
				this.log.debug(sprintf("getOn %s", this.address));
				callback(null, 0);
			});
		return [service, this.statelessSwitch];
	}

}

class MHScenario {
	constructor(log, config) {
		this.config = config || {};
		this.mh = config.parent.controller;
		this.name = config.name;
		this.address = config.address;
		this.displayName = config.name;
		this.UUID = UUIDGen.generate(sprintf("scenario-%s", config.address));
		this.log = log;

		this.state = 0;
		this.running = 0;
		this.log.info(sprintf("LegrandMyHome::MHScenario create object: %s", this.address));
	}

	getServices() {
		var service = new Service.AccessoryInformation();
		service.setCharacteristic(Characteristic.Name, this.name)
			.setCharacteristic(Characteristic.Manufacturer, "Simone Tisa")
			.setCharacteristic(Characteristic.Model, "Scenario")
			.setCharacteristic(Characteristic.FirmwareRevision, version)
			.setCharacteristic(Characteristic.SerialNumber, "Address " + this.address);

		this.scenarioService = new LegrandMyHome.ScenarioService(this.name);
		this.scenarioService.getCharacteristic(Characteristic.Active)
			.on('set', (value, callback) => {
				this.state = value;
				this.mh.enableScenarioCommand(this.address, this.state);
				this.log.debug(sprintf("setOn %s = %s", this.address, this.state));
				callback(null);
			})
			.on('get', (callback) => {
				this.log.debug(sprintf("getOn %s", this.address));
				callback(null, this.state);
			});
		this.scenarioService.getCharacteristic(LegrandMyHome.SimpleBoolean)
			.on('set', (value, callback) => {
				this.running = value;
				this.mh.runScenarioCommand(this.address, this.running);
				this.log.debug(sprintf("runOn %s = %s", this.address, this.state));
				callback(null);
			})
			.on('get', (callback) => {
				this.log.debug(sprintf("getOn %s", this.address));
				callback(null, this.running);
			});
		return [service, this.scenarioService];
	}

}


class MHDryContact {
	constructor(log, config) {
		this.config = config || {};
		this.mh = config.parent.controller;
		this.name = config.name;
		this.address = config.address;
		this.displayName = config.name;
		this.UUID = UUIDGen.generate(sprintf("drycontact-%s", config.address));
		this.log = log;
		this.type = config.type;
		this.numberOpened = 0;
		this.durationhandle = null;
		this.duration = configSeconds(this, 'duration', 30);
		this.firstGet = true;
		this.lastOpening = 0;
		this.lastActivation = 0;
		this.state = config.state || false;
		this.ExtraPersistedData = {};
		this.log.info(sprintf("LegrandMyHome::MHDryContact create object: %s", this.address));
	}

	identify(callback) {
		this.log("Identify requested!");
		callback(); // success
	}

	getServices() {
		var service = new Service.AccessoryInformation();
		service.setCharacteristic(Characteristic.Name, this.name)
			.setCharacteristic(Characteristic.Manufacturer, "Simone Tisa")
			.setCharacteristic(Characteristic.Model, "Dry-contact Sensor")
			.setCharacteristic(Characteristic.FirmwareRevision, version)
			.setCharacteristic(Characteristic.SerialNumber, "Address " + this.address);

		switch (this.type) {
			case 'Contact':
				this.dryContactService = new Service.ContactSensor(this.name);
				this.LoggingService = new LegrandMyHome.FakeGatoHistoryService("door", this, historyOptions(this));
				this.dryContactService.addCharacteristic(LegrandMyHome.LastActivation);
				this.dryContactService.addCharacteristic(LegrandMyHome.TimesOpened);
				this.dryContactService.addCharacteristic(LegrandMyHome.ResetTotal);
				this.dryContactService.addCharacteristic(LegrandMyHome.Char118);
				this.dryContactService.addCharacteristic(LegrandMyHome.Char119);
				this.ExtraPersistedData = this.LoggingService.getExtraPersistedData();
				if (this.ExtraPersistedData != undefined) {
					this.numberOpened = this.ExtraPersistedData.numberOpened || 0;
					this.lastOpening = this.ExtraPersistedData.lastOpening || 0;
					this.lastReset = this.ExtraPersistedData.lastReset || 0;
				}

				this.dryContactService.getCharacteristic(Characteristic.ContactSensorState)
					.on('get', (callback) => {
						this.log.debug(sprintf("getContactSensorState %s = %s", this.address, this.state));
						if (this.firstGet) {
							this.firstGet = false;
							this.LoggingService.addEntry({ time: moment().unix(), status: this.state });
						}
						callback(null, this.state);
					});
				this.dryContactService.getCharacteristic(Characteristic.ContactSensorState)
					.on('change', () => {
						this.log.debug(sprintf("changeContactSensorState %s = %s", this.address, this.state));
						this.ExtraPersistedData = this.LoggingService.getExtraPersistedData();
						if (this.ExtraPersistedData != undefined && this.ExtraPersistedData.lastReset != undefined)
						{
							this.lastReset = this.ExtraPersistedData.lastReset || 0;
						}
						if (this.ExtraPersistedData != undefined && this.ExtraPersistedData.numberOpened != undefined)
						{
							this.numberOpened = this.ExtraPersistedData.numberOpened;
						}
						this.lastOpening = moment().unix() - this.LoggingService.getInitialTime();
						if (this.state) {

							if (this.ExtraPersistedData != undefined && this.ExtraPersistedData.numberOpened != undefined)
								this.numberOpened = this.ExtraPersistedData.numberOpened + 1;
							else
								this.numberOpened++;
						}
						this.LoggingService.setExtraPersistedData({ numberOpened: this.numberOpened, lastOpening: this.lastOpening, lastReset: this.lastReset });
						this.LoggingService.addEntry({ time: moment().unix(), status: this.state });
					});
				this.dryContactService.getCharacteristic(LegrandMyHome.ResetTotal)
					.on('set', (value, callback) => {
						this.ExtraPersistedData = this.LoggingService.getExtraPersistedData();
						if (this.ExtraPersistedData != undefined && this.ExtraPersistedData.lastOpening != undefined)
						{
							this.lastOpening = this.ExtraPersistedData.lastOpening;
						}
						this.numberOpened = 0;
						this.lastReset = value;
						this.LoggingService.setExtraPersistedData({ numberOpened: this.numberOpened, lastOpening: this.lastOpening, lastReset: this.lastReset });
						this.LoggingService.addEntry({ time: moment().unix(), status: this.state });
						callback(null);
					})
					.on('get', (callback) => {
						this.ExtraPersistedData = this.LoggingService.getExtraPersistedData();
						if (this.ExtraPersistedData != undefined)
							this.lastReset = this.ExtraPersistedData.lastReset;
						callback(null, this.lastReset);
					});
				this.dryContactService.getCharacteristic(LegrandMyHome.TimesOpened)
					.on('get', (callback) => {
						this.ExtraPersistedData = this.LoggingService.getExtraPersistedData();
						if (this.ExtraPersistedData != undefined)
							this.numberOpened = this.ExtraPersistedData.numberOpened;
						this.log.debug(sprintf("getNumberOpened = %f", this.numberOpened));
						callback(null, this.numberOpened);
					});
				this.dryContactService.getCharacteristic(LegrandMyHome.LastActivation)
					.on('get', (callback) => {
						this.ExtraPersistedData = this.LoggingService.getExtraPersistedData();
						if (this.ExtraPersistedData != undefined)
							this.lastOpening = this.ExtraPersistedData.lastOpening;
						this.log.debug(sprintf("lastOpening = %f", this.lastOpening));
						callback(null, this.lastOpening);
					});
				return [service, this.dryContactService, this.LoggingService];
			case 'Leak':
				this.dryContactService = new Service.LeakSensor(this.name);
				this.dryContactService.getCharacteristic(Characteristic.LeakDetected)
					.on('get', (callback) => {
						this.log.debug(sprintf("getLeakSensorState %s = %s", this.address, this.state));
						callback(null, this.state);
					});
				return [service, this.dryContactService];
			case 'Motion':
				this.dryContactService = new Service.MotionSensor(this.name);
				this.LoggingService = new LegrandMyHome.FakeGatoHistoryService("motion", this, historyOptions(this));
				this.dryContactService.addCharacteristic(LegrandMyHome.Sensitivity);
				this.dryContactService.addCharacteristic(LegrandMyHome.Duration);
				this.dryContactService.addCharacteristic(LegrandMyHome.LastActivation);
				this.dryContactService.setCharacteristic(LegrandMyHome.Duration, this.duration);
				this.ExtraPersistedData = this.LoggingService.getExtraPersistedData();
				if (this.ExtraPersistedData != undefined) {
					this.lastActivation = this.ExtraPersistedData.lastActivation || 0;
				}
				this.dryContactService.getCharacteristic(Characteristic.MotionDetected)
					.on('get', (callback) => {
						this.log.debug(sprintf("getMotionSensorState %s = %s", this.address, this.state));
						if (this.firstGet) {
							this.firstGet = false;
							this.LoggingService.addEntry({ time: moment().unix(), status: this.state });
						}
						callback(null, this.state);
					});
				this.dryContactService.getCharacteristic(Characteristic.MotionDetected)
					.on('change', () => {
						this.log.debug(sprintf("changeMotionSensorState %s = %s", this.address, this.state));
						this.lastActivation = moment().unix() - this.LoggingService.getInitialTime();
						this.LoggingService.setExtraPersistedData({ lastActivation: this.lastActivation });
						this.LoggingService.addEntry({ time: moment().unix(), status: this.state });

					});
				this.dryContactService.getCharacteristic(LegrandMyHome.Duration)
					.on('set', (value, callback) => {
						this.duration = value;
						callback(null);
					})
					.on('get', (callback) => {
						callback(null, this.duration);
					});
				this.dryContactService.getCharacteristic(LegrandMyHome.LastActivation)
					.on('get', (callback) => {
						this.ExtraPersistedData = this.LoggingService.getExtraPersistedData();
						if (this.ExtraPersistedData != undefined)
							this.lastActivation = this.ExtraPersistedData.lastActivation;
						this.log.debug(sprintf("lastActivation = %f", this.lastActivation));
						callback(null, this.lastActivation);
					});

				return [service, this.dryContactService, this.LoggingService];
			default:
				this.dryContactService = new Service.ContactSensor(this.name);
				this.dryContactService.getCharacteristic(Characteristic.ContactSensorState)
					.on('get', (callback) => {
						this.log.debug(sprintf("getContactSensorState %s = %s", this.address, this.state));
						callback(null, this.state);
					});
				return [service, this.dryContactService];
		}


	}
}

class MHAux {
	constructor(log, config) {
		this.config = config || {};
		this.mh = config.parent.controller;
		this.name = config.name;
		this.address = config.address;
		this.displayName = config.name;
		this.UUID = UUIDGen.generate(sprintf("aux-%s", config.address));
		this.log = log;
		this.type = config.type;

		this.state = false;
		this.log.info(sprintf("LegrandMyHome::MHAux create object: %s", this.address));
	}

	getServices() {
		var service = new Service.AccessoryInformation();
		service.setCharacteristic(Characteristic.Name, this.name)
			.setCharacteristic(Characteristic.Manufacturer, "Simone Tisa")
			.setCharacteristic(Characteristic.Model, "AUX")
			.setCharacteristic(Characteristic.FirmwareRevision, version)
			.setCharacteristic(Characteristic.SerialNumber, "Address " + this.address);

		switch (this.type) {
			case 'Contact':
				this.AUXService = new Service.ContactSensor(this.name);
				this.AUXService.getCharacteristic(Characteristic.ContactSensorState)
					.on('get', (callback) => {
						this.log.debug(sprintf("getContactSensorState %s = %s", this.address, this.state));
						callback(null, this.state);
					});
				break;
			case 'Leak':
				this.AUXService = new Service.LeakSensor(this.name);
				this.AUXService.getCharacteristic(Characteristic.LeakDetected)
					.on('get', (callback) => {
						this.log.debug(sprintf("getLeakSensorState %s = %s", this.address, this.state));
						callback(null, this.state);
					});
				break;
			case 'Motion':
				this.AUXService = new Service.MotionSensor(this.name);
				this.AUXService.getCharacteristic(Characteristic.MotionDetected)
					.on('get', (callback) => {
						this.log.debug(sprintf("getMotionSensorState %s = %s", this.address, this.state));
						callback(null, this.state);
					});
				break;
			case 'Gas':
				this.AUXService = new Service.CarbonMonoxideSensor(this.name);
				this.AUXService.getCharacteristic(Characteristic.CarbonMonoxideDetected)
					.on('get', (callback) => {
						this.log.debug(sprintf("getGasSensorState %s = %s", this.address, this.state));
						callback(null, this.state);
					});
				break;
			default:
				this.AUXService = new Service.ContactSensor(this.name);
				this.AUXService.getCharacteristic(Characteristic.ContactSensorState)
					.on('get', (callback) => {
						this.log.debug(sprintf("getContactSensorState %s = %s", this.address, this.state));
						callback(null, this.state);
					});
				break;
		}

		return [service, this.AUXService];
	}
}

class MHAlarm {
	constructor(log, config) {
		this.config = config || {};
		this.mh = config.parent.controller;
		this.name = config.name;
		this.displayName = config.name;
		this.UUID = UUIDGen.generate(sprintf("alarm-%s", config.address));
		this.log = log;

		this.state = Characteristic.SecuritySystemCurrentState.DISARMED;
		this.target = Characteristic.SecuritySystemCurrentState.DISARMED;
		this.fault = Characteristic.StatusFault.NO_FAULT;
		this.tampered = Characteristic.StatusTampered.NOT_TAMPERED;
		this.lowbattery = Characteristic.StatusLowBattery.BATTERY_LEVEL_NORMAL;
		this.batterycharging = Characteristic.ChargingState.NOT_CHARGING;
		this.batterylevel = 100;
		this.zone = [true, true, true, true, false, false, false, false];
		this.active = false;
		this.triggered = false;

		this.log.info(sprintf("LegrandMyHome::MHAlarm create object"));

	}

	getServices() {
		var service = new Service.AccessoryInformation();
		service.setCharacteristic(Characteristic.Name, this.name)
			.setCharacteristic(Characteristic.Manufacturer, "Simone Tisa")
			.setCharacteristic(Characteristic.Model, "Alarm 3486")
			.setCharacteristic(Characteristic.FirmwareRevision, version)
			.setCharacteristic(Characteristic.SerialNumber, "Name- " + this.name);

		this.alarmService = new Service.SecuritySystem(this.name);
		this.alarmService.getCharacteristic(Characteristic.SecuritySystemCurrentState)
			.on('get', (callback) => {
				this.log.debug(sprintf("alarm current = %d", this.state));
				callback(null, this.state);
			});
		this.alarmService.getCharacteristic(Characteristic.SecuritySystemTargetState)
			.on('get', (callback) => {
				this.log.debug(sprintf("alarm get target = %d", this.target));
				callback(null, this.target);
			})
			.on('set', (value, callback) => {
				this.log.debug(sprintf("alarm set target= %d", this.target));
				callback(null);
			});
		this.alarmService.getCharacteristic(Characteristic.StatusFault)
			.on('get', (callback) => {
				this.log.debug(sprintf("alarm status fault get = %s", this.fault));
				callback(null, this.fault);
			});
		this.alarmService.getCharacteristic(Characteristic.StatusTampered)
			.on('get', (callback) => {
				this.log.debug(sprintf("alarm status tampered get = %s", this.tampered));
				callback(null, this.tampered);
			});
		this.alarmBatteryService = new Service.Battery(this.name);
		this.alarmBatteryService.getCharacteristic(Characteristic.StatusLowBattery)
			.on('get', (callback) => {
				this.log.debug(sprintf("alarm statuslowbatery = %d", this.lowbattery));
				callback(null, this.lowbattery);
			});
		this.alarmBatteryService.getCharacteristic(Characteristic.BatteryLevel)
			.on('get', (callback) => {
				this.log.debug(sprintf("alarm batterylevel = %d", this.batterylevel));
				callback(null, this.batterylevel);
			});
		this.alarmBatteryService.getCharacteristic(Characteristic.ChargingState)
			.on('get', (callback) => {
				this.log.debug(sprintf("alarm batterycharging = %d", this.batterycharging));
				callback(null, this.batterycharging);
			});


		return [service, this.alarmService, this.alarmBatteryService];
	}
}

class MHControlledLoad {
	constructor(log, config) {
		this.config = config || {};
		this.mh = config.parent.controller;
		this.name = config.name;
		this.address = config.address;
		this.displayName = config.name;
		this.UUID = UUIDGen.generate(sprintf("controlledload-%s", config.address));
		this.log = log;

		this.enabled = true;
		this.forced = 0;
		this.log.info(sprintf("LegrandMyHome::MHControlledLoad create priority: %s", this.address));
	}

	getServices() {
		var service = new Service.AccessoryInformation();
		service.setCharacteristic(Characteristic.Name, this.name)
			.setCharacteristic(Characteristic.Manufacturer, "Simone Tisa")
			.setCharacteristic(Characteristic.Model, "Controlled load")
			.setCharacteristic(Characteristic.FirmwareRevision, version)
			.setCharacteristic(Characteristic.SerialNumber, "Priority " + this.address);

		this.controlledLoad = new LegrandMyHome.ControlledLoadService(this.name);

		this.controlledLoad.getCharacteristic(Characteristic.Active)
			.on('set', (value, callback) => {
				this.log.debug(sprintf("setOn %s = %s", this.address, value));

				if (value == 1) {
					this.enabled = true;
					this.forced = value;
					this.mh.forcedLoadCommand(this.address, this.forced);
					callback(null);
				}
				else {
					this.forced = 0;
					this.controlledLoad.getCharacteristic(Characteristic.Active).getValue(null);
					setTimeout(function () {
						this.forced = 1;
						this.controlledLoad.getCharacteristic(Characteristic.Active).getValue(null);
					}.bind(this), 500);
					callback(null);
				}

			})
			.on('get', (callback) => {
				this.log.debug(sprintf("getOn %s", this.address));
				callback(null, this.forced);
			});
		this.controlledLoad.getCharacteristic(Characteristic.OutletInUse)
			.on('get', (callback) => {
				this.log.debug(sprintf("getOn %s", this.address));
				callback(null, this.enabled);
			});
		return [service, this.controlledLoad];
	}

}

class MHIrrigation {
	constructor(log, config) {
		this.config = config || {};
		this.mh = config.parent.controller;
		this.name = config.name;
		this.address = config.address;
		this.groups = config.groups || []; 		/* TODO */
		this.pul = config.pul || false;
		this.displayName = config.name;
		this.UUID = UUIDGen.generate(sprintf("irrigation-%s", config.address));
		this.log = log;
		this.power = false;
		this.RemDuration = 1;
		this.timer = configSeconds(this, 'timer', 1);
		this.timerHandle = 0;
		this.log.info(sprintf("LegrandMyHome::MHIrrigation create object: %s", this.address));
		this.mh.addLightBusDevice(this.address);
		var address = this.address.split("/");
		this.bus = parseInt(address[0]);
		this.ambient = parseInt(address[1]);
		this.pl = parseInt(address[2]);
		this.lastActivation = 0;
		this.ExtraPersistedData = {};
		this.firstGet = true;
		this.data131 = "";
		this.waterFlux = 1000;
		this.totalWaterAmount = 0;
		this.currentWaterAmount = 0;
		this.timeOpening = 0;
		this.lastReset = 0;
	}

	getServices() {
		var service = new Service.AccessoryInformation();
		service.setCharacteristic(Characteristic.Name, this.name)
			.setCharacteristic(Characteristic.Manufacturer, "Simone Tisa")
			.setCharacteristic(Characteristic.Model, "Irrigation")
			.setCharacteristic(Characteristic.FirmwareRevision, version)
			.setCharacteristic(Characteristic.SerialNumber, "Address " + this.bus + "-" + this.ambient + "-" + this.pl);

		this.IrrigationService = new Service.Valve(this.name);

		this.LoggingService = new LegrandMyHome.FakeGatoHistoryService("aqua", this, historyOptions(this, true));
		this.ExtraPersistedData = this.LoggingService.getExtraPersistedData();
		if (this.ExtraPersistedData != undefined) {
			this.lastActivation = this.ExtraPersistedData.lastActivation || 0;
			this.waterFlux = this.ExtraPersistedData.waterFlux || 1000;
			this.totalWaterAmount = this.ExtraPersistedData.totalWaterAmount || 0;
			this.lastReset = this.ExtraPersistedData.lastReset || 0;
		}

		this.LoggingService.addCharacteristic(LegrandMyHome.Char11D);
		this.LoggingService.addCharacteristic(LegrandMyHome.Char131);
		this.IrrigationService.addCharacteristic(LegrandMyHome.ResetTotal);
		this.IrrigationService.setCharacteristic(Characteristic.ValveType, 1);
		this.IrrigationService.setCharacteristic(Characteristic.SetDuration, this.timer);
		this.LoggingService.getCharacteristic(LegrandMyHome.Char131)
			.on('get', (callback) => {
				this.ExtraPersistedData = this.LoggingService.getExtraPersistedData();
				if (this.ExtraPersistedData != undefined) {
					this.lastActivation = this.ExtraPersistedData.lastActivation || 0;
					this.waterFlux = this.ExtraPersistedData.waterFlux || 1000;
					this.totalWaterAmount = this.ExtraPersistedData.totalWaterAmount || 0;
					this.lastReset = this.ExtraPersistedData.lastReset || 0;
				}
				this.data131 = Format("0002230003021b04040c4156323248314130303036330602080007042a3000000b0200000501000204f82c00001401030f0400000000450505000000004609050000000e000042064411051c0005033c0000003a814b42a34d8c4047110594186d19071ad91ab40000003c00000048060500000000004a06050000000000d004 %s 9b04 %s 2f0e %s 00000000 00000000 %s 2d06 0000000000001e02300c",
					numToHex(swap32(this.lastActivation), 8),
					numToHex(swap32(moment().unix() - this.LoggingService.getInitialTime()), 8),
					numToHex(swap32(this.totalWaterAmount), 8),
					numToHex(swap16(this.waterFlux), 4)
				);
				this.log.debug("Data 131 %s: %s", this.name, this.data131);
				callback(null, hexToBase64(this.data131));
			});
		this.LoggingService.getCharacteristic(LegrandMyHome.Char11D)
			.on('set', (_value, callback) => {
				var valHex = base64ToHex(_value);
				this.log.debug("Data 11D %s: %s", this.name, valHex);
				var substringCommand = valHex.substring(0, 4);
				this.ExtraPersistedData = this.LoggingService.getExtraPersistedData();
				if (this.ExtraPersistedData != undefined) {
					this.lastActivation = this.ExtraPersistedData.lastActivation || 0;
					this.waterFlux = this.ExtraPersistedData.waterFlux || 1000;
					this.totalWaterAmount = this.ExtraPersistedData.totalWaterAmount || 0;
					this.lastReset = this.ExtraPersistedData.lastReset || 0;
				}
				if (substringCommand == "2e02") {   //set waterFlux
					var substringFlux = valHex.substring(4);
					var valFluxInt = parseInt(substringFlux, 16);
					this.waterFlux = swap16(valFluxInt);
				}

				if (substringCommand == "2f04") {  //reset totalizer
					var substringLastReset = valHex.substring(4);
					var valLastResetInt = parseInt(substringLastReset, 16);
					this.lastReset = swap32(valLastResetInt);
					this.totalWaterAmount = 0;
				}

				this.LoggingService.setExtraPersistedData({ lastActivation: this.lastActivation, waterFlux: this.waterFlux, totalWaterAmount: this.totalWaterAmount, lastReset: this.lastReset });
				this.LoggingService.addEntry({ time: moment().unix(), status: this.power });
				this.log.debug("New flux %s: %s", this.name, this.waterFlux);
				callback(null);
			});
		this.IrrigationService.getCharacteristic(Characteristic.Active)
			.on('set', (_value, callback) => {
				this.log.debug(sprintf("setIrrigation %s = %s", this.address, _value));
				this.power = _value;
				if (this.power) {
					this.mh.relayTimedOn(this.address, this.timer / 3600, this.timer / 60, this.timer % 60);
				}
				else {
					this.mh.relayCommand(this.address, this.power);
				}

				callback(null);
			})
			.on('get', (callback) => {
				this.log.debug(sprintf("getIrrigation %s = %s", this.address, this.power));
				callback(null, this.power);
			});
		this.IrrigationService.getCharacteristic(Characteristic.InUse)
			.on('get', (callback) => {
				if (this.firstGet) {
					this.firstGet = false;
					this.LoggingService.addEntry({ time: moment().unix(), status: this.power });
				}
				callback(null, this.power);
			})
			.on('change', () => {
				this.ExtraPersistedData = this.LoggingService.getExtraPersistedData();
				if (this.ExtraPersistedData != undefined) {
					this.lastActivation = this.ExtraPersistedData.lastActivation || 0;
					this.waterFlux = this.ExtraPersistedData.waterFlux || 1000;
					this.totalWaterAmount = this.ExtraPersistedData.totalWaterAmount || 0;
					this.lastReset = this.ExtraPersistedData.lastReset || 0;
				}
				if (this.power) {
					setTimeout(function () {
						this.mh.getRelayDuration(this.address);
					}.bind(this), 1000);
					this.timeOpening = moment().unix();
				}
				else {
					clearInterval(this.timerHandle);
					if (moment().unix() - this.timeOpening > 0) {
						this.currentWaterAmount = (moment().unix() - this.timeOpening) * this.waterFlux;
						this.totalWaterAmount += this.currentWaterAmount;
					}
					else
						this.currentWaterAmount = 0;
					this.RemDuration = 0;
					this.IrrigationService.setCharacteristic(Characteristic.RemainingDuration, this.RemDuration);
				}
				this.log.debug(sprintf("changeIrrigation %s = %s", this.address, this.power));
				this.lastActivation = moment().unix() - this.LoggingService.getInitialTime();

				this.LoggingService.setExtraPersistedData({ lastActivation: this.lastActivation, waterFlux: this.waterFlux, totalWaterAmount: this.totalWaterAmount, lastReset: this.lastReset });
				this.LoggingService.addEntry({ time: moment().unix(), status: this.power, waterAmount: this.currentWaterAmount });
			});
		this.IrrigationService.getCharacteristic(Characteristic.SetDuration)
			.on('set', (time, callback) => {
				this.timer = time;
				callback(null);
			})
			.on('get', (callback) => {
				callback(null, this.timer);
			});
		this.IrrigationService.getCharacteristic(Characteristic.RemainingDuration)
			.on('set', (time, callback) => {
				this.RemDuration = time;
				callback(null);
			})
			.on('get', (callback) => {
				callback(null, this.RemDuration);
			});
		this.IrrigationService.getCharacteristic(LegrandMyHome.ResetTotal)
				.on('get', (callback) => {
					this.ExtraPersistedData = this.LoggingService.getExtraPersistedData();
					if (this.ExtraPersistedData != undefined) {
						this.lastActivation = this.ExtraPersistedData.lastActivation || 0;
						this.waterFlux = this.ExtraPersistedData.waterFlux || 1000;
						this.totalWaterAmount = this.ExtraPersistedData.totalWaterAmount || 0;
						this.lastReset = this.ExtraPersistedData.lastReset || 0;
					}
					callback(null, this.lastReset);
				});

		return [service, this.IrrigationService, this.LoggingService];
	}
}

/*
 * MHGroup : accessoire de commande de groupe OpenWebNet.
 * Envoie une commande de groupe (#<group>) pour piloter plusieurs appareils à la fois.
 * Les groupes n'ayant pas de retour d'état sur le bus, l'état affiché dans HomeKit est
 * optimiste (on suppose que la commande a réussi), comme pour les trames personnalisées.
 *   - type "light" (défaut) : lumières / relais (WHO=1)
 *   - type "blind"          : volets (WHO=2)
 */
class MHGroup {
	constructor(log, config) {
		this.config = config || {};
		this.mh = config.parent.controller;
		this.name = config.name;
		this.group = config.group;
		this.type = (config.type || 'light').toLowerCase();
		this.invert = config.invert || false;
		this.time = configSeconds(this, 'time', 0); /* temps de course optionnel (s) pour l'animation du volet */
		this.displayName = config.name;
		this.UUID = UUIDGen.generate(sprintf("group-%s-%s", this.type, config.group));
		this.log = log;

		this.power = false;
		this.bri = 100;
		this.state = Characteristic.PositionState.STOPPED;
		this.currentPosition = 0;
		this.targetPosition = 0;
		this.moveHandle = null;
		this.log.info(sprintf("LegrandMyHome::MHGroup create object: %s (group %s)", this.type, this.group));
	}

	getServices() {
		var service = new Service.AccessoryInformation();
		service.setCharacteristic(Characteristic.Name, this.name)
			.setCharacteristic(Characteristic.Manufacturer, "Simone Tisa")
			.setCharacteristic(Characteristic.Model, "Group")
			.setCharacteristic(Characteristic.FirmwareRevision, version)
			.setCharacteristic(Characteristic.SerialNumber, "Group " + this.group);

		if (this.type == 'blind') {
			this.windowCoveringService = new Service.WindowCovering(this.name);

			this.windowCoveringService.getCharacteristic(Characteristic.PositionState)
				.on('get', (callback) => {
					callback(null, this.state);
				});

			this.windowCoveringService.getCharacteristic(Characteristic.CurrentPosition)
				.on('get', (callback) => {
					callback(null, this.currentPosition);
				});

			this.windowCoveringService.getCharacteristic(Characteristic.TargetPosition)
				.on('set', (value, callback) => {
					this.targetPosition = value;
					this.log.debug(sprintf("group setTargetPosition %s = %s", this.group, this.targetPosition));

					/* HomeKit: position plus haute = plus ouvert. OWN: 1=monte, 2=descend. */
					var action;
					if (value == this.currentPosition) {
						action = 0; /* stop */
						this.state = Characteristic.PositionState.STOPPED;
					} else if (value > this.currentPosition) {
						action = this.invert ? 2 : 1;
						this.state = Characteristic.PositionState.INCREASING;
					} else {
						action = this.invert ? 1 : 2;
						this.state = Characteristic.PositionState.DECREASING;
					}
					this.mh.groupBlindCommand(this.group, action);
					this.windowCoveringService.getCharacteristic(Characteristic.PositionState).getValue(null);

					/* Pas de retour d'état sur un groupe : on anime puis on se stabilise. */
					clearTimeout(this.moveHandle);
					this.moveHandle = setTimeout(function () {
						this.currentPosition = this.targetPosition;
						this.state = Characteristic.PositionState.STOPPED;
						this.windowCoveringService.getCharacteristic(Characteristic.CurrentPosition).getValue(null);
						this.windowCoveringService.getCharacteristic(Characteristic.PositionState).getValue(null);
					}.bind(this), (this.time > 0 ? this.time : 1) * 1000);

					callback(null);
				})
				.on('get', (callback) => {
					callback(null, this.targetPosition);
				});

			/* Arrêt manuel via HoldPosition */
			this.windowCoveringService.getCharacteristic(Characteristic.HoldPosition)
				.on('set', (value, callback) => {
					if (value) {
						this.mh.groupBlindCommand(this.group, 0);
						clearTimeout(this.moveHandle);
						this.currentPosition = this.targetPosition;
						this.state = Characteristic.PositionState.STOPPED;
						this.windowCoveringService.getCharacteristic(Characteristic.PositionState).getValue(null);
					}
					callback(null);
				});

			return [service, this.windowCoveringService];
		}

		if (this.type == 'dimmer') {
			this.lightBulbService = new Service.Lightbulb(this.name);

			this.lightBulbService.getCharacteristic(Characteristic.On)
				.on('set', (value, callback) => {
					this.power = (value > 0);
					if (this.power && this.bri == 0) {
						this.bri = 100;
					}
					this.log.debug(sprintf("group setPower %s = %s", this.group, this.power));
					this.mh.groupRelayCommand(this.group, this.power);
					callback(null);
				})
				.on('get', (callback) => {
					callback(null, this.power);
				});

			this.lightBulbService.getCharacteristic(Characteristic.Brightness)
				.on('set', (level, callback) => {
					this.bri = parseInt(level);
					this.power = (this.bri > 0);
					this.log.debug(sprintf("group setBrightness %s = %d", this.group, this.bri));
					this.mh.groupDimmerCommand(this.group, this.bri);
					callback(null);
				})
				.on('get', (callback) => {
					callback(null, this.bri);
				});

			return [service, this.lightBulbService];
		}

		/* défaut : groupe de lumières */
		this.lightBulbService = new Service.Lightbulb(this.name);
		this.lightBulbService.getCharacteristic(Characteristic.On)
			.on('set', (value, callback) => {
				this.power = (value > 0);
				this.log.debug(sprintf("group setPower %s = %s", this.group, this.power));
				this.mh.groupRelayCommand(this.group, this.power);
				callback(null);
			})
			.on('get', (callback) => {
				callback(null, this.power);
			});

		return [service, this.lightBulbService];
	}
}
