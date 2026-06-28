# Changelog

## 1.0.0

Première version publiée sous le nom **MyHome Concept V1** (`homebridge-myhome-concept`).

### Changed
- Renommage : paquet npm `homebridge-myhome-concept`, nom affiché « MyHome Concept V1 ».
- L'alias de plateforme reste `LegrandMyHome` : **aucun `config.json` existant à modifier**.

Reprend l'ensemble des évolutions ci-dessous (compatibilité Homebridge v2, accessoire de
groupe `MHGroup`, synchronisation d'état par groupe, variateur de groupe).

## 0.5.0

### Added
- **Synchronisation d'état par groupe** : tout appareil peut déclarer une propriété `groups`
  (liste de numéros). Quand une commande de groupe est détectée sur le bus, les membres
  mettent à jour leur état HomeKit (lumières, variateurs, volets). Décodage des trames de
  groupe ajouté dans `lib/mhclient.js` + handlers `onGroupRelay` / `onGroupDimmer` /
  `onGroupBlind` dans la plateforme.
- **`MHGroup` type `dimmer`** : variateur de groupe (On/Off + luminosité), via la nouvelle
  méthode client `groupDimmerCommand()`.
- Schéma de configuration : propriété `groups` (membres) et type `dimmer`.

## 0.4.0

### Added
- Nouvel accessoire **`MHGroup`** : commande de groupe OpenWebNet (`#<group>`) pour piloter
  plusieurs appareils à la fois depuis une seule tuile HomeKit.
  - `type: "light"` (défaut) — groupe de lumières/relais (WHO=1), exposé en Lightbulb.
  - `type: "blind"` — groupe de volets (WHO=2), exposé en WindowCovering avec arrêt via HoldPosition,
    options `invert` et `time`.
  - L'état est optimiste (les groupes ne renvoient pas d'état sur le bus).
- Méthodes client `groupRelayCommand()` et `groupBlindCommand()` dans `lib/mhclient.js`.
- Schéma de configuration (`config.schema.json`) mis à jour : type `MHGroup`, champ `group`,
  types `light` / `blind`.

## 0.3.0

Compatibilité **Homebridge v2** (HAP-NodeJS v1), tout en restant compatible Homebridge v1.

### Changed
- `engines` : Node `^20 || ^22 || ^24`, Homebridge `^1.6.0 || ^2.0.0`.
- Enums HAP (`Formats` / `Perms` / `Units`) récupérés depuis `api.hap` au lieu de la
  classe `Characteristic` (supprimé en HAP-NodeJS v1), avec repli pour Homebridge v1.
- `Service.BatteryService` remplacé par `Service.Battery`.
- `new Buffer(...)` remplacé par `Buffer.from(...)`.
- Dépendances modernisées : `debug ^4`, `moment ^2.30`, `sprintf-js ^1.1`,
  `fakegato-history ^0.6.5` ; suppression de la dépendance erronée `net`.

### Added
- Shim de compatibilité réinstallant `Characteristic.getValue()` (retiré en v2) via
  `emit('get')` + `updateValue`, afin de préserver le mécanisme de rafraîchissement.
- `config.schema.json` pour la configuration via l'interface Homebridge UI.

### Fixed
- UUID de la caractéristique `SimpleBoolean` (écrasait par erreur celui de `TimesOpened`).

## 0.2.0
- Version initiale du fork `homebridge-myhome-own`.
