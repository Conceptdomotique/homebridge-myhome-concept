# Changelog

## 2.0.2

Plugin désormais **Verified by Homebridge**. Cette version reprend les deux suggestions
de l'équipe Homebridge lors de la vérification.

### Fixed
- Le plugin ne modifie plus la limite d'écouteurs de tout le processus Homebridge
  (`process.setMaxListeners(0)`), ce qui masquait cet avertissement pour les autres
  plugins.
- Les durées de la config sont bornées : `time` (0 à 600 s), `timer` (1 à 86 400 s),
  `duration` (1 à 3 600 s) et `refresh` (1 à 3 600 s). Une valeur au-delà d'environ
  24,8 jours faisait partir la minuterie immédiatement. Une valeur hors limites est
  ramenée dans l'intervalle, avec un avertissement dans les logs ; l'interface de
  configuration de Homebridge les refuse aussi.

## 2.0.1

Corrections demandées par les vérifications automatiques de Homebridge.

### Fixed
- `config.schema.json` : les champs obligatoires sont déclarés avec un tableau
  `required` au niveau de l'objet, comme l'exige JSON Schema, au lieu de
  `"required": true` sur chaque champ.
- `config.schema.json` : ajout du champ `name` (nom de la plateforme dans les logs,
  facultatif).
- `package.json` : mot-clé `supports-hap`.
- Chargement du client OpenWebNet par un `require` statique.

## 2.0.0

Version préparée pour la candidature au badge « Verified by Homebridge ».
**Aucun `config.json` à modifier, et les accessoires existants sont conservés dans
HomeKit** (pièces, scènes et automatisations comprises).

### Changed
- **Plateforme dynamique.** Le plugin était une plateforme statique : il passe en
  plateforme dynamique, seule forme acceptée pour le badge. L'identifiant de chaque
  accessoire est calculé comme Homebridge le faisait jusqu'ici
  (`<platform>:<name>`), et les services gardent leur type et leur sous-type :
  HomeKit retrouve les mêmes accessoires. Vérifié en démarrant Homebridge 2.5.1 avec
  la 1.0.0 puis avec cette version sur la même installation : les 190 identifiants
  HomeKit (AID/IID) existants sont tous inchangés.
- Comme avant, **renommer un appareil dans la config le recrée dans HomeKit** : le nom
  sert d'identifiant. Un appareil retiré de la config est maintenant retiré de
  Homebridge proprement.
- **Node.js 22, 24 ou 26** (versions LTS supportées). Node 20 n'est plus pris en charge.
- Historique Eve toujours enregistré dans le dossier de Homebridge. L'option
  `storage: "googleDrive"` est abandonnée : son autorisation se faisait dans une
  console interactive au premier démarrage et elle exigeait un module non installé.
  Elle est ignorée avec un avertissement. Attention : c'était aussi le choix par
  défaut quand `storage` n'était pas renseigné.

### Fixed
- **Sous Homebridge 2, six types d'accessoires ne se chargeaient pas** :
  `MHPowerMeter`, `MHDryContact` (contact et mouvement), `MHControlledLoad`,
  `MHRain`, `MHScenario` et `MHIrrigation`. Leurs caractéristiques et services sur
  mesure (Eve) étaient déclarés avec un motif refusé par HAP-NodeJS v1 ; ils sont
  réécrits en classes, avec les mêmes UUID.
- **`MHTimedRelay` était exclu de HomeKit sous Homebridge 2** (permissions de
  caractéristique invalides : `Perms.READ` / `Perms.WRITE` n'existent plus).
- `MHPowerMeter` levait une exception non gérée une dizaine de secondes après le
  démarrage, ce qui arrêtait Homebridge.
- Une trame de la passerelle qui faisait échouer un handler pouvait arrêter
  Homebridge : l'erreur est désormais journalisée et la trame suivante traitée.
- Sans adresse de passerelle, le plugin ne démarre plus (il tentait de se connecter
  à une adresse vide) ; sans liste `devices`, il ne plante plus.
- Une entrée de configuration invalide (type inconnu, nom manquant, nom en double)
  est ignorée avec un message au lieu de bloquer l'appareil ou le plugin.
- Les connexions à la passerelle sont fermées à l'arrêt de Homebridge.

### Added
- Tests automatiques (`npm test`) avec une fausse passerelle OpenWebNet, exécutés
  en CI sur Node 22 / 24 / 26 et Homebridge 1.x / 2.x.
- Workflow de publication : un tag `vX.Y.Z` publie sur npm et crée la release
  GitHub avec les notes de ce fichier.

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
