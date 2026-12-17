const ShellyTRVAccessory = require('./accessory');

const PLUGIN_NAME = 'homebridge-shelly-trv';
const PLATFORM_NAME = 'ShellyTRV';

class ShellyTRVPlatform {
  constructor(log, config, api) {
    this.log = log;
    this.config = config || {};
    this.api = api;
    this.accessories = new Map();
    this.accessoryInstances = new Map();

    // Warte auf Homebridge Initialisierung
    this.api.on('didFinishLaunching', () => {
      this.log('Shelly TRV Platform gestartet');
      this.loadAccessories();
    });

    // Cleanup beim Beenden von Homebridge
    this.api.on('shutdown', () => {
      this.shutdown();
    });
  }

  configureAccessory(accessory) {
    this.log('Konfiguriere Accessory:', accessory.displayName);
    this.accessories.set(accessory.UUID, accessory);
  }

  loadAccessories() {
    const devices = this.config.devices || [];

    if (devices.length === 0) {
      this.log.warn('Keine Shelly TRV Geräte in der Konfiguration gefunden');
    }

    const configuredUuids = new Set();

    devices.forEach((deviceConfig, index) => {
      const uuid = this.api.hap.uuid.generate(deviceConfig.ip || `device-${index}`);

      // Mehrfach konfigurierte Geräte (gleiche IP/UUID) ignorieren
      if (configuredUuids.has(uuid)) {
        this.log.warn(`Doppelte Gerätekonfiguration für ${deviceConfig.name || deviceConfig.ip} ignoriert`);
        return;
      }
      configuredUuids.add(uuid);

      // Prüfe ob Accessory bereits existiert
      let accessory = this.accessories.get(uuid);

      if (!accessory) {
        // Erstelle neues Accessory
        this.log('Erstelle neues Accessory:', deviceConfig.name);
        accessory = new this.api.platformAccessory(
          deviceConfig.name || `Shelly TRV ${index + 1}`,
          uuid
        );
        this.api.registerPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, [accessory]);
        this.accessories.set(uuid, accessory);
      } else {
        this.log('Accessory bereits vorhanden:', accessory.displayName);
      }

      // Falls bereits eine Instanz existiert, diese sauber beenden
      const existingInstance = this.accessoryInstances.get(uuid);
      if (existingInstance) {
        existingInstance.shutdown();
      }

      // Initialisiere Shelly TRV Service (mit Platform-Referenz)
      const instance = new ShellyTRVAccessory(this.log, accessory, deviceConfig, this.api, this);
      this.accessoryInstances.set(uuid, instance);
    });

    // Nicht mehr konfigurierte Accessories entfernen und Instanzen beenden
    for (const [uuid, accessory] of this.accessories) {
      if (configuredUuids.has(uuid)) {
        continue;
      }

      const instance = this.accessoryInstances.get(uuid);
      if (instance) {
        instance.shutdown();
        this.accessoryInstances.delete(uuid);
      }

      this.log('Entferne nicht mehr konfiguriertes Accessory:', accessory.displayName);
      this.api.unregisterPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, [accessory]);
      this.accessories.delete(uuid);
    }
  }

  shutdown() {
    for (const instance of this.accessoryInstances.values()) {
      instance.shutdown();
    }
    this.accessoryInstances.clear();
  }
}

module.exports = ShellyTRVPlatform;
