/*
 * Tests de la plateforme avec l'API Homebridge réelle et une fausse passerelle OpenWebNet.
 * Aucune installation MyHome n'est nécessaire : `npm test`.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';

const require = createRequire(import.meta.url);
// Les modules internes de Homebridge ne sont pas exposés par son champ "exports".
const hbDist = path.dirname(require.resolve('homebridge'));
const internal = (file) => import(pathToFileURL(path.join(hbDist, file)).href);
const { HomebridgeAPI } = await internal('api.js');
const { PlatformAccessory } = await internal('platformAccessory.js');
const { User } = await internal('user.js');
const plugin = require('../index.js');

const storage = fs.mkdtempSync(path.join(os.tmpdir(), 'myhome-test-'));
User.setStoragePath(storage);

/* ------------------------------------------------------------------ */
/* Fausse passerelle : connexion non authentifiée, enregistre les trames */
/* ------------------------------------------------------------------ */
class FakeGateway {
	constructor() {
		this.received = [];
		this.monitors = new Set();
		this.sockets = new Set();
		this.server = net.createServer((socket) => {
			this.sockets.add(socket);
			socket.on('close', () => { this.sockets.delete(socket); this.monitors.delete(socket); });
			socket.on('error', () => { });
			socket.write('*#*1##');
			socket.on('data', (buf) => {
				for (const frame of buf.toString().split('##').filter(Boolean).map(f => f + '##')) {
					if (frame === '*99*0##' || frame === '*99*1##') {
						if (frame === '*99*1##') this.monitors.add(socket);
						socket.write('*#*1##');
					} else {
						this.received.push(frame);
					}
				}
			});
		});
	}
	listen() {
		return new Promise((resolve) => this.server.listen(0, '127.0.0.1', () => {
			this.port = this.server.address().port;
			resolve();
		}));
	}
	push(frame) {
		for (const s of this.monitors) s.write(frame);
	}
	close() {
		for (const s of this.sockets) s.destroy();
		return new Promise((resolve) => this.server.close(resolve));
	}
}

const waitFor = async (predicate, ms = 3000) => {
	const end = Date.now() + ms;
	while (Date.now() < end) {
		if (predicate()) return true;
		await new Promise((r) => setTimeout(r, 20));
	}
	return false;
};

const silentLog = () => {
	const log = (...a) => log.info(...a);
	log.lines = [];
	for (const level of ['info', 'warn', 'error', 'debug', 'success']) {
		log[level] = (...a) => log.lines.push([level, a.join(' ')]);
	}
	return log;
};

/* Charge le plugin dans une instance d'API Homebridge et rend la plateforme. */
const startPlatform = (config, cached = []) => {
	const api = new HomebridgeAPI();
	let Platform;
	api.registerPlatform = (_plugin, _name, ctor) => { Platform = ctor; };
	const registered = [], unregistered = [];
	api.registerPlatformAccessories = (p, n, accs) => {
		accs.forEach((a) => { a._associatedPlugin = p; a._associatedPlatform = n; });
		registered.push(...accs);
	};
	api.unregisterPlatformAccessories = (_p, _n, accs) => unregistered.push(...accs);
	api.updatePlatformAccessories = () => { };
	plugin(api);
	const log = silentLog();
	const platform = new Platform(log, { platform: 'LegrandMyHome', ...config }, api);
	cached.forEach((a) => platform.configureAccessory(a));
	api.signalFinished();
	const connected = () => waitFor(() => platform.controller.monitor && platform.controller.monitor.isConnected
		&& platform.controller.command && platform.controller.command.isConnected);
	return { api, platform, log, registered, unregistered, connected, stop: () => api.signalShutdown() };
};

let gateway;
before(async () => { gateway = new FakeGateway(); await gateway.listen(); });
after(async () => { await gateway.close(); fs.rmSync(storage, { recursive: true, force: true }); });

const baseConfig = () => ({ ipaddress: '127.0.0.1', port: gateway.port, setclock: false });
const sample = JSON.parse(fs.readFileSync(new URL('../sample_config.json', import.meta.url))).platforms[0].devices;

test("UUID identique à celui de l'ancienne plateforme statique", () => {
	const { api, registered, stop } = startPlatform({ ...baseConfig(), devices: [{ accessory: 'MHRelay', name: 'Cuisine', address: '0/1/2' }] });
	assert.equal(registered.length, 1);
	assert.equal(registered[0].UUID, api.hap.uuid.generate('LegrandMyHome:Cuisine'));
	stop();
});

test('chaque type de la config d\'exemple crée un accessoire', () => {
	const devices = sample.map((d) => ({ ...d, storage: 'fs' }));
	const { registered, log, stop } = startPlatform({ ...baseConfig(), devices });
	assert.deepEqual(log.lines.filter(([l]) => l === 'error'), []);
	assert.equal(registered.length, devices.length);
	for (const acc of registered) {
		assert.ok(acc.services.length >= 2, `${acc.displayName} doit avoir au moins un service en plus de l'information`);
	}
	stop();
});

test('une lumière envoie la trame OpenWebNet et suit l\'état du bus', async () => {
	const { registered, connected, stop } = startPlatform({ ...baseConfig(), devices: [{ accessory: 'MHRelay', name: 'Salon', address: '0/1/2' }] });
	const { Service, Characteristic } = (new HomebridgeAPI()).hap;
	const on = registered[0].getService(Service.Lightbulb).getCharacteristic(Characteristic.On);
	assert.ok(await connected(), 'connexions établies');

	gateway.received.length = 0;
	await on.handleSetRequest(true);
	assert.ok(await waitFor(() => gateway.received.includes('*1*1*12##')), 'trame d\'allumage reçue par la passerelle');

	gateway.push('*1*0*12##');
	assert.ok(await waitFor(() => on.value === false), 'état éteint remonté depuis le bus');
	gateway.push('*1*1*12##');
	assert.ok(await waitFor(() => on.value === true), 'état allumé remonté depuis le bus');
	stop();
});

test('un accessoire restauré du cache est recâblé sans être réenregistré', async () => {
	const devices = [{ accessory: 'MHRelay', name: 'Bureau', address: '0/1/3' }];
	const first = startPlatform({ ...baseConfig(), devices });
	const serialized = PlatformAccessory.serialize(first.registered[0]);
	first.stop();

	const cached = PlatformAccessory.deserialize(JSON.parse(JSON.stringify(serialized)));
	const second = startPlatform({ ...baseConfig(), devices }, [cached]);
	assert.equal(second.registered.length, 0);
	assert.equal(second.unregistered.length, 0);

	const { Service, Characteristic } = (new HomebridgeAPI()).hap;
	const lights = cached.services.filter((s) => s.UUID === Service.Lightbulb.UUID);
	assert.equal(lights.length, 1, 'un seul service lumière après restauration');
	assert.ok(await second.connected());
	gateway.received.length = 0;
	await lights[0].getCharacteristic(Characteristic.On).handleSetRequest(true);
	assert.ok(await waitFor(() => gateway.received.includes('*1*1*13##')));
	second.stop();
});

test('un accessoire retiré de la config est retiré de Homebridge', () => {
	const api = new HomebridgeAPI();
	const orphan = new PlatformAccessory('Ancien', api.hap.uuid.generate('LegrandMyHome:Ancien'));
	const { unregistered, stop } = startPlatform({ ...baseConfig(), devices: [] }, [orphan]);
	assert.deepEqual(unregistered.map((a) => a.displayName), ['Ancien']);
	stop();
});

test('sans adresse de passerelle, le plugin ne démarre pas et ne lève rien', () => {
	const { registered, unregistered, log, platform } = startPlatform({});
	assert.equal(platform.controller, undefined);
	assert.equal(registered.length + unregistered.length, 0);
	assert.ok(log.lines.some(([l, m]) => l === 'warn' && m.includes('ipaddress')));
});

test('les entrées invalides ou en double sont ignorées avec un message', () => {
	const { registered, log, stop } = startPlatform({
		...baseConfig(),
		devices: [
			{ accessory: 'MHRelay', name: 'Double', address: '0/1/4' },
			{ accessory: 'MHRelay', name: 'Double', address: '0/1/5' },
			{ accessory: 'MHInconnu', name: 'X' },
			{ accessory: 'MHRelay', address: '0/1/6' },
			null,
		],
	});
	assert.equal(registered.length, 1);
	assert.equal(log.lines.filter(([l]) => l === 'warn' || l === 'error').length, 4);
	stop();
});

test('une trame qui fait échouer un handler ne fait pas tomber Homebridge', async () => {
	const { platform, log, connected, stop } = startPlatform({ ...baseConfig(), devices: [{ accessory: 'MHRelay', name: 'Garage', address: '0/1/7' }] });
	assert.ok(await connected());
	platform.onRelay = () => { throw new Error('boum'); };
	gateway.push('*1*1*17##');
	assert.ok(await waitFor(() => log.lines.some(([l, m]) => l === 'error' && m.includes('boum'))));
	stop();
});

test('les durées hors limites sont bornées avec un avertissement', () => {
	const { platform, log, stop } = startPlatform({
		...baseConfig(),
		devices: [
			{ accessory: 'MHBlind', name: 'Volet', address: '0/2/1', time: 99999999 },
			{ accessory: 'MHDryContact', name: 'Mouvement', address: '1', type: 'Motion', duration: 3000000 },
			{ accessory: 'MHPowerMeter', name: 'Compteur', address: '0', refresh: 0 },
			{ accessory: 'MHTimedRelay', name: 'Minuterie', address: '0/1/8', timer: 'abc' },
		],
	});
	const byName = Object.fromEntries(platform.devices.map((d) => [d.name, d]));
	assert.equal(byName.Volet.time, 600);
	assert.equal(byName.Mouvement.duration, 3600);
	assert.equal(byName.Compteur.refresh, 1);
	assert.equal(byName.Minuterie.timer, 1);
	assert.equal(log.lines.filter(([l, m]) => l === 'warn' && m.includes('hors limites')).length, 3);
	stop();
});

test('le plugin ne modifie pas la limite d\'écouteurs du processus', () => {
	const before = process.getMaxListeners();
	const { stop } = startPlatform({ ...baseConfig(), devices: [] });
	assert.equal(process.getMaxListeners(), before);
	stop();
});
