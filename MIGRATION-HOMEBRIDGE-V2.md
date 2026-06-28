# Migration vers Homebridge v2 (MyHome Concept V1 / `homebridge-myhome-concept`)

Ce document liste **toutes** les modifications nécessaires pour rendre le plugin
compatible Homebridge v2 (HAP‑NodeJS v1), **tout en restant compatible Homebridge v1**.

Les changements sont volontairement minimalistes : la logique métier (OpenWebNet,
gestion des accessoires) n'est pas touchée. Seules les API supprimées par HAP‑NodeJS v1
sont corrigées.

Source officielle : <https://github.com/homebridge/homebridge/wiki/Updating-To-Homebridge-v2.0>

---

## 1. Ce qui casse réellement dans ce plugin

L'analyse du code a relevé exactement **3 familles d'API supprimées** utilisées par le plugin :

| API supprimée en HAP‑NodeJS v1 | Où dans le code | Remplacement |
|---|---|---|
| Enums via la classe `Characteristic` (`Characteristic.Formats`, `Characteristic.Perms`) | `index.js` lignes ~55 à ~191 (définition des caractéristiques Eve custom) | `api.hap.Formats`, `api.hap.Perms` |
| `Characteristic.getValue()` | `index.js` : ~60 appels `…getCharacteristic(X).getValue(null)` | `Characteristic.value` / shim (voir §3) |
| `Service.BatteryService` | `index.js` ligne ~1911 | `Service.Battery` |

À cela s'ajoute un nettoyage non bloquant mais recommandé sous Node ≥ 20 :
`new Buffer(...)` → `Buffer.from(...)` (`index.js` lignes 16 et 21, et à vérifier dans `lib/mhclient.js`).

> Bonnes nouvelles : le plugin **n'utilise pas** `updateReachability()`,
> `getServiceByUUIDAndSubType()`, `setPrimaryService()`, `Core`/`BridgedCore`,
> ni `Characteristic.ProgramMode` — donc rien à faire de ce côté.
> Les handlers `.on('get'/'set', callback)` restent supportés en v2, on les garde tels quels.

---

## 2. `package.json` (déjà fourni)

Le fichier `package.json` mis à jour est livré à côté de ce guide. Changements :

- `engines.node` → `^20.0.0 || ^22.0.0 || ^24.0.0` (Node 18 abandonné par HB v2)
- `engines.homebridge` → `^1.6.0 || ^2.0.0` (signale au UI que le plugin est « v2‑ready »)
- `debug` `^2` → `^4.4.0`
- `moment` → `^2.30.1`, `sprintf-js` → `^1.1.3`
- `fakegato-history` `^0.5.6` → `^0.6.5` (versions ≥ 0.6 compatibles HAP‑NodeJS v1)
- suppression de la dépendance bidon **`net`** (c'est un module natif Node, ce paquet npm n'a rien à voir)
- ajout de `homebridge ^2.0.0` en `devDependencies` (pour tester)
- `version` → `0.3.0`

Après remplacement : `rm -rf node_modules package-lock.json && npm install`.

---

## 3. `index.js`

### 3.1 — Bloc d'initialisation : capturer les enums + shim `getValue`

C'est **le** changement central. Au lieu de réécrire les ~60 appels `getValue(null)`
disséminés dans le code, on réinstalle une méthode `getValue` compatible v2 sur le
prototype `Characteristic`. Elle reproduit fidèlement l'ancien comportement
(déclencher le handler `get` puis pousser la valeur à HomeKit), mais via les
primitives encore présentes en HAP‑NodeJS v1 (`emit('get')` + `updateValue`).

**AVANT** (lignes ~44 à ~49) :

```js
module.exports = function (homebridge) {
	Service = homebridge.hap.Service;
	Characteristic = homebridge.hap.Characteristic;
	Accessory = homebridge.platformAccessory;
	UUIDGen = homebridge.hap.uuid;
	var FakeGatoHistoryService = require('fakegato-history')(homebridge);
```

**APRÈS** :

```js
// Enums : en HB v2 ils ne sont plus exposés via la classe Characteristic.
// On les récupère depuis api.hap (avec repli HB v1 pour rester rétro-compatible).
var Formats, Perms, Units;

module.exports = function (homebridge) {
	Service = homebridge.hap.Service;
	Characteristic = homebridge.hap.Characteristic;
	Accessory = homebridge.platformAccessory;
	UUIDGen = homebridge.hap.uuid;

	// HB v2 : api.hap.Formats / api.hap.Perms / api.hap.Units
	// HB v1 : repli sur Characteristic.Formats / .Perms / .Units
	Formats = homebridge.hap.Formats || Characteristic.Formats;
	Perms   = homebridge.hap.Perms   || Characteristic.Perms;
	Units   = homebridge.hap.Units   || Characteristic.Units;

	// Shim de compatibilité : Characteristic.getValue() a été supprimé en HAP-NodeJS v1.
	// Ce plugin l'utilise partout pour « rafraîchir » une caractéristique (déclencher
	// le handler 'get' et pousser la valeur à HomeKit). On le réimplémente proprement.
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
```

> Grâce à ce shim, **aucun** des appels `…getCharacteristic(X).getValue(null)` n'a besoin
> d'être modifié. Si vous préférez une migration « pure » sans shim, il faudrait remplacer
> chaque `char.getValue(null)` par un `char.updateValue(<valeur calculée>)` — beaucoup plus
> de modifications et de risques. Le shim est l'approche recommandée ici.

### 3.2 — Définitions des caractéristiques Eve custom (lignes ~52 à ~196)

Remplacer dans **chaque** `setProps({...})` :

- `Characteristic.Formats.` → `Formats.`
- `Characteristic.Perms.`   → `Perms.`

**Exemple** — `CurrentPowerConsumption` (lignes ~52‑63) :

**AVANT**
```js
LegrandMyHome.CurrentPowerConsumption = function () {
	Characteristic.call(this, 'Consumption', 'E863F10D-079E-48FF-8F27-9C2605A29F52');
	this.setProps({
		format: Characteristic.Formats.UINT16,
		unit: "Watts",
		maxValue: 100000,
		minValue: 0,
		minStep: 1,
		perms: [Characteristic.Perms.READ, Characteristic.Perms.NOTIFY]
	});
	this.value = this.getDefaultValue();
};
```

**APRÈS**
```js
LegrandMyHome.CurrentPowerConsumption = function () {
	Characteristic.call(this, 'Consumption', 'E863F10D-079E-48FF-8F27-9C2605A29F52');
	this.setProps({
		format: Formats.UINT16,
		unit: "Watts",
		maxValue: 100000,
		minValue: 0,
		minStep: 1,
		perms: [Perms.READ, Perms.NOTIFY]
	});
	this.value = this.getDefaultValue();
};
```

Le même remplacement s'applique aux caractéristiques suivantes (mêmes lignes du fichier) :
`TotalConsumption`, `ResetTotal`, `Sensitivity`, `Duration`, `LastActivation`,
`TimesOpened`, `Char118`, `Char119`, `Char131`, `Char11D`, `SimpleBoolean`.

Astuce : un simple rechercher‑remplacer global sur le fichier fait tout d'un coup —
remplacer `Characteristic.Formats.` par `Formats.` puis `Characteristic.Perms.` par `Perms.`.
(Ces deux motifs n'apparaissent **que** dans ces définitions, le remplacement global est sûr.)

> ⚠️ Bug préexistant à corriger au passage, ligne ~195 :
> `LegrandMyHome.TimesOpened.UUID = '6C716596-...';` écrase l'UUID de `TimesOpened`
> alors que la ligne concerne `SimpleBoolean`. Ce devrait être
> `LegrandMyHome.SimpleBoolean.UUID = '6C716596-A86D-4810-86A7-6F258DE448C3';`.
> Sans lien avec la v2, mais autant le corriger.

### 3.3 — `Service.BatteryService` → `Service.Battery` (ligne ~1911)

**AVANT**
```js
this.alarmBatteryService = new Service.BatteryService(this.name);
```

**APRÈS**
```js
this.alarmBatteryService = new Service.Battery(this.name);
```

Les caractéristiques utilisées juste après (`StatusLowBattery`, `BatteryLevel`,
`ChargingState`) sont inchangées : elles existent toujours dans `Service.Battery`.

### 3.4 — `new Buffer` → `Buffer.from` (lignes 16 et 21, non bloquant)

**AVANT**
```js
var hexToBase64 = function (val) {
	return new Buffer(('' + val).replace(/[^0-9A-F]/ig, ''), 'hex').toString('base64');
};
var base64ToHex = function (val) {
	if (!val)
		return val;
	return new Buffer(val, 'base64').toString('hex');
};
```

**APRÈS**
```js
var hexToBase64 = function (val) {
	return Buffer.from(('' + val).replace(/[^0-9A-F]/ig, ''), 'hex').toString('base64');
};
var base64ToHex = function (val) {
	if (!val)
		return val;
	return Buffer.from(val, 'base64').toString('hex');
};
```

---

## 4. `lib/mhclient.js`

Ce module est le client TCP OpenWebNet : il n'utilise **aucune** API HAP, donc rien
de bloquant pour la v2. Vérifiez simplement s'il contient des `new Buffer(...)` et,
le cas échéant, remplacez-les par `Buffer.from(...)` (même logique qu'au §3.4) pour
éviter les avertissements de dépréciation sous Node ≥ 20.

---

## 5. Tester

1. Sur une instance de test (ou un child bridge dédié) :
   ```bash
   npm install -g homebridge@^2.0.0
   # ou via l'UI Homebridge : passer le canal sur « 2.0 beta/latest »
   ```
2. Installer la version modifiée du plugin et redémarrer Homebridge.
3. Vérifier dans les logs : aucun crash au chargement, message
   `Registering platform 'homebridge-myhome.LegrandMyHome'`.
4. Tester chaque type d'accessoire réellement utilisé (lumière, volet, thermostat,
   capteur, compteur Eve…) : commande **et** remontée d'état (c'est ce que valide le shim `getValue`).
5. Surveiller les `WARNING` HAP : la v2 valide plus strictement les valeurs de
   caractéristiques (type/plage). Si un avertissement apparaît, c'est qu'une valeur
   envoyée est hors plage — à corriger à la source.

Une fois validé sur matériel réel, le plugin affichera la coche verte « v2‑ready »
dans l'UI Homebridge grâce au champ `engines.homebridge`.

---

## 6. Récapitulatif des modifications

- [x] `package.json` : engines + dépendances (fichier fourni)
- [ ] `index.js` §3.1 : capture `Formats`/`Perms`/`Units` + shim `getValue`
- [ ] `index.js` §3.2 : `Characteristic.Formats.`→`Formats.`, `Characteristic.Perms.`→`Perms.`
- [ ] `index.js` §3.3 : `Service.BatteryService` → `Service.Battery`
- [ ] `index.js` §3.4 : `new Buffer` → `Buffer.from`
- [ ] `lib/mhclient.js` : vérifier/remplacer `new Buffer`
- [ ] (optionnel) corriger le bug d'UUID `SimpleBoolean` ligne ~195
