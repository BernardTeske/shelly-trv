const ShellyAPIClient = require('./api-client');

const POLL_INTERVAL_MS = 30000;
const STATUS_UPDATE_DELAY_MS = 1000;

class ShellyTRVAccessory {
  constructor(log, accessory, config, api, platform, apiClient = null) {
    this.log = log;
    this.accessory = accessory;
    this.config = config;
    this.api = api;
    this.hap = api.hap;
    this.platform = platform;

    // API Client initialisieren (mit optionaler alternativer IP)
    this.apiClient = apiClient || new ShellyAPIClient(log, config.ip, platform, config.alternativeIp || null);

    // Logging-Tracking für reduziertes Logging
    this.lastStatusLog = null;

    // Letzte bekannte Solltemperatur (für Heizung an/aus)
    this.lastTargetTemperature = null;

    // Timer und Lifecycle
    this.pollInterval = null;
    this.statusUpdateTimer = null;
    this.destroyed = false;

    // Service erstellen oder abrufen
    this.thermostatService = this.accessory.getService(this.hap.Service.Thermostat) ||
                             this.accessory.addService(this.hap.Service.Thermostat);

    // Accessory-Informationen setzen
    const infoService = this.accessory.getService(this.hap.Service.AccessoryInformation) ||
                        this.accessory.addService(this.hap.Service.AccessoryInformation);
    infoService
      .setCharacteristic(this.hap.Characteristic.Manufacturer, 'Shelly')
      .setCharacteristic(this.hap.Characteristic.Model, 'TRV Gen1')
      .setCharacteristic(this.hap.Characteristic.SerialNumber, config.ip || 'Unknown');

    // Characteristics konfigurieren
    this.setupCharacteristics();

    // Initialisiere Characteristics und starte danach das Polling
    this.ready = this.initializeAndStart();
  }

  setupCharacteristics() {
    // Target Temperature (Solltemperatur)
    this.thermostatService
      .getCharacteristic(this.hap.Characteristic.TargetTemperature)
      .setProps({
        minValue: 5,
        maxValue: 35,
        minStep: 0.5
      })
      .onGet(() => this.getTargetTemperature())
      .onSet((value) => this.setTargetTemperature(value));

    // Current Temperature (Aktuelle Temperatur)
    this.thermostatService
      .getCharacteristic(this.hap.Characteristic.CurrentTemperature)
      .setProps({
        minValue: -50,
        maxValue: 100,
        minStep: 0.1
      })
      .onGet(() => this.getCurrentTemperature());

    // Target Heating Cooling State
    this.thermostatService
      .getCharacteristic(this.hap.Characteristic.TargetHeatingCoolingState)
      .setProps({
        validValues: [
          this.hap.Characteristic.TargetHeatingCoolingState.OFF,
          this.hap.Characteristic.TargetHeatingCoolingState.HEAT
        ]
      })
      .onGet(() => this.getTargetHeatingCoolingState())
      .onSet((value) => this.setTargetHeatingCoolingState(value));

    // Current Heating Cooling State
    this.thermostatService
      .getCharacteristic(this.hap.Characteristic.CurrentHeatingCoolingState)
      .onGet(() => this.getCurrentHeatingCoolingState());

    // Temperature Display Units (immer Celsius)
    this.thermostatService
      .getCharacteristic(this.hap.Characteristic.TemperatureDisplayUnits)
      .onGet(() => this.hap.Characteristic.TemperatureDisplayUnits.CELSIUS)
      .onSet(() => {
        // Immer Celsius verwenden, andere Einheiten ignorieren
      });
  }

  _getThermostat(status) {
    if (status && Array.isArray(status.thermostats) && status.thermostats[0]) {
      return status.thermostats[0];
    }
    return null;
  }

  _extractTargetTemperature(status) {
    const thermostat = this._getThermostat(status);

    // Prüfe die tatsächliche Struktur: thermostats[0].target_t.value
    if (thermostat && thermostat.target_t && thermostat.target_t.value !== undefined) {
      return thermostat.target_t.value;
    }
    if (status && status.target_t !== undefined) {
      // Fallback für andere mögliche Strukturen
      return typeof status.target_t === 'object' ? status.target_t.value : status.target_t;
    }
    if (status && status.target_pos !== undefined) {
      // Fallback: Wenn noch alte API-Struktur vorhanden ist
      return this.targetPosToTemperature(status.target_pos);
    }
    return null;
  }

  _extractCurrentTemperature(status) {
    const thermostat = this._getThermostat(status);

    // Prüfe die tatsächliche Struktur: thermostats[0].tmp.value
    if (thermostat && thermostat.tmp && thermostat.tmp.value !== undefined) {
      return thermostat.tmp.value;
    }
    if (status && status.temp !== undefined) {
      // Fallback für andere mögliche Strukturen
      return typeof status.temp === 'object' ? status.temp.value : status.temp;
    }
    return null;
  }

  _extractIsEnabled(status) {
    const thermostat = this._getThermostat(status);

    // Prüfe ob Thermostat aktiviert ist: thermostats[0].target_t.enabled
    if (thermostat && thermostat.target_t && thermostat.target_t.enabled !== undefined) {
      return thermostat.target_t.enabled === true;
    }
    if (status && status.target_t_enabled !== undefined) {
      return status.target_t_enabled === 1 || status.target_t_enabled === true;
    }
    if (status && status.target_t !== undefined) {
      // Wenn target_t gesetzt ist und > 5°C, dann ist es aktiviert
      const targetTemp = typeof status.target_t === 'object' ? status.target_t.value : status.target_t;
      return targetTemp > 5;
    }
    if (status && status.target_pos !== undefined && status.target_pos > 0) {
      // Fallback für alte API-Struktur
      return true;
    }
    return false;
  }

  _extractValvePosition(status) {
    const thermostat = this._getThermostat(status);

    if (thermostat && thermostat.pos !== undefined) {
      return thermostat.pos;
    }
    if (status && status.valve_pos !== undefined) {
      return status.valve_pos;
    }
    return 0;
  }

  async getTargetTemperature() {
    try {
      const status = await this.apiClient.getStatus();
      const targetTemp = this._extractTargetTemperature(status);

      if (targetTemp !== null && targetTemp !== undefined) {
        this.log.debug(`Target Temperature abgerufen: ${targetTemp}°C`);
        return targetTemp;
      }

      throw new Error('Keine Target Temperature verfügbar');
    } catch (error) {
      this.log.error(`Fehler beim Abrufen der Target Temperature: ${error.message}`);
      throw error;
    }
  }

  async setTargetTemperature(value) {
    try {
      this.log(`Setze Target Temperature auf ${value}°C`);

      await this.apiClient.setTargetTemperature(value);
      this.lastTargetTemperature = value;

      // Aktualisiere den Status verzögert, damit das Gerät den neuen Wert übernommen hat
      this.scheduleStatusUpdate();
    } catch (error) {
      this.log.error(`Fehler beim Setzen der Target Temperature: ${error.message}`);
      throw error;
    }
  }

  async getCurrentTemperature() {
    try {
      const status = await this.apiClient.getStatus();
      const temperature = this._extractCurrentTemperature(status);

      if (temperature !== null && temperature !== undefined) {
        this.log.debug(`Current Temperature abgerufen: ${temperature}°C`);
        return temperature;
      }

      throw new Error('Keine Current Temperature verfügbar');
    } catch (error) {
      this.log.error(`Fehler beim Abrufen der Current Temperature: ${error.message}`);
      throw error;
    }
  }

  async getTargetHeatingCoolingState() {
    try {
      const status = await this.apiClient.getStatus();
      if (!status) {
        return this.hap.Characteristic.TargetHeatingCoolingState.OFF;
      }

      const isEnabled = this._extractIsEnabled(status);
      return isEnabled
        ? this.hap.Characteristic.TargetHeatingCoolingState.HEAT
        : this.hap.Characteristic.TargetHeatingCoolingState.OFF;
    } catch (error) {
      this.log.error(`Fehler beim Abrufen des Target Heating Cooling State: ${error.message}`);
      return this.hap.Characteristic.TargetHeatingCoolingState.OFF;
    }
  }

  async setTargetHeatingCoolingState(value) {
    try {
      if (value === this.hap.Characteristic.TargetHeatingCoolingState.OFF) {
        // Thermostat deaktivieren, Solltemperatur bleibt erhalten
        this.log('Deaktiviere Thermostat (Heizung aus)');
        await this.apiClient.setTargetTemperatureEnabled(false);
      } else if (value === this.hap.Characteristic.TargetHeatingCoolingState.HEAT) {
        // Thermostat aktivieren (auf letzte bekannte Temperatur oder Standard)
        this.log('Aktiviere Thermostat (Heizung an)');

        const currentStatus = await this.apiClient.getStatus();
        const currentTarget = this._extractTargetTemperature(currentStatus);

        let targetTemp = 20; // Standard
        if (currentTarget !== null && currentTarget !== undefined && currentTarget > 5) {
          targetTemp = currentTarget;
        } else if (this.lastTargetTemperature !== null && this.lastTargetTemperature > 5) {
          targetTemp = this.lastTargetTemperature;
        }

        await this.apiClient.setTargetTemperature(targetTemp);
        this.lastTargetTemperature = targetTemp;
      }

      this.scheduleStatusUpdate();
    } catch (error) {
      this.log.error(`Fehler beim Setzen des Target Heating Cooling State: ${error.message}`);
      throw error;
    }
  }

  async getCurrentHeatingCoolingState() {
    try {
      const status = await this.apiClient.getStatus();
      if (!status) {
        return this.hap.Characteristic.CurrentHeatingCoolingState.OFF;
      }

      // Zeige Heizstatus basierend auf pos (Ventilposition): thermostats[0].pos
      const valvePos = this._extractValvePosition(status);
      const state = valvePos > 10 // Wenn Ventil mehr als 10% geöffnet ist
        ? this.hap.Characteristic.CurrentHeatingCoolingState.HEAT
        : this.hap.Characteristic.CurrentHeatingCoolingState.OFF;
      return state;
    } catch (error) {
      this.log.error(`Fehler beim Abrufen des Current Heating Cooling State: ${error.message}`);
      return this.hap.Characteristic.CurrentHeatingCoolingState.OFF;
    }
  }

  // Hilfsfunktionen für Temperatur-Konvertierung (Fallback für alte API-Struktur)
  targetPosToTemperature(targetPos) {
    // target_pos 0-100 → Temperatur 5-35°C
    // Formel: temp = 5 + (target_pos * 0.3)
    // Diese Funktion wird nur als Fallback verwendet, wenn die neue API-Struktur nicht verfügbar ist
    return Math.round((5 + (targetPos * 0.3)) * 2) / 2; // Runden auf 0.5
  }

  /**
   * Aktualisiert die Characteristics anhand eines Status-Objekts
   * @param {Object} status
   * @returns {boolean} true, wenn Thermostat-Daten verarbeitet wurden
   */
  applyStatus(status) {
    const thermostat = this._getThermostat(status);
    if (!thermostat) {
      return false;
    }

    // Aktualisiere Current Temperature: thermostats[0].tmp.value
    if (thermostat.tmp && thermostat.tmp.value !== undefined) {
      this.thermostatService
        .updateCharacteristic(this.hap.Characteristic.CurrentTemperature, thermostat.tmp.value);
    }

    // Update Heating Cooling States: thermostats[0].target_t.enabled
    let isEnabled = false;
    if (thermostat.target_t && thermostat.target_t.enabled !== undefined) {
      isEnabled = thermostat.target_t.enabled === true;
    }

    // Aktualisiere Target Temperature: thermostats[0].target_t.value
    if (thermostat.target_t && thermostat.target_t.value !== undefined) {
      const targetTemp = thermostat.target_t.value;
      this.thermostatService
        .updateCharacteristic(this.hap.Characteristic.TargetTemperature, targetTemp);

      // Nur gültige bzw. aktive Sollwerte als letzte Temperatur merken
      if (targetTemp > 5 || isEnabled) {
        this.lastTargetTemperature = targetTemp;
      }
    }

    const targetState = isEnabled
      ? this.hap.Characteristic.TargetHeatingCoolingState.HEAT
      : this.hap.Characteristic.TargetHeatingCoolingState.OFF;
    this.thermostatService
      .updateCharacteristic(this.hap.Characteristic.TargetHeatingCoolingState, targetState);

    // Current State basierend auf Ventilposition: thermostats[0].pos
    const valvePos = thermostat.pos !== undefined ? thermostat.pos : 0;
    const currentState = valvePos > 10
      ? this.hap.Characteristic.CurrentHeatingCoolingState.HEAT
      : this.hap.Characteristic.CurrentHeatingCoolingState.OFF;
    this.thermostatService
      .updateCharacteristic(this.hap.Characteristic.CurrentHeatingCoolingState, currentState);

    // Debug-Logging reduziert - nur bei Änderungen oder alle 5 Minuten
    const now = Date.now();
    if (!this.lastStatusLog || (now - this.lastStatusLog) > 300000) { // Alle 5 Minuten
      const currentTemp = thermostat.tmp && thermostat.tmp.value !== undefined ? thermostat.tmp.value : 'N/A';
      const targetTemp = thermostat.target_t && thermostat.target_t.value !== undefined ? thermostat.target_t.value : 'N/A';
      this.log.debug(`Status aktualisiert - Temp: ${currentTemp}°C, Target: ${targetTemp}°C, Valve: ${valvePos}%, Enabled: ${isEnabled}`);
      this.lastStatusLog = now;
    }

    return true;
  }

  /**
   * Initialisiert die Characteristics mit einem frischen Statusabruf
   * und startet anschließend das Polling.
   */
  async initializeAndStart() {
    this.thermostatService
      .updateCharacteristic(this.hap.Characteristic.TemperatureDisplayUnits, this.hap.Characteristic.TemperatureDisplayUnits.CELSIUS);

    try {
      const status = await this.apiClient.getStatus(true);
      if (this.destroyed) {
        return;
      }

      if (!this.applyStatus(status)) {
        this.thermostatService
          .updateCharacteristic(this.hap.Characteristic.TargetTemperature, 20);
        this.thermostatService
          .updateCharacteristic(this.hap.Characteristic.CurrentTemperature, 20);
      }
    } catch (error) {
      this.log.error(`Fehler beim Initialisieren der Characteristics: ${error.message}`);
      this.thermostatService
        .updateCharacteristic(this.hap.Characteristic.TargetTemperature, 20);
      this.thermostatService
        .updateCharacteristic(this.hap.Characteristic.CurrentTemperature, 20);
    }

    if (!this.destroyed) {
      this.startPolling();
    }
  }

  // Status-Polling
  startPolling() {
    if (this.pollInterval || this.destroyed) {
      return;
    }

    // Polling alle 30 Sekunden; jeder Poll fragt frisch ab, Getter nutzen den Cache
    this.pollInterval = setInterval(() => {
      this.updateStatus(true);
    }, POLL_INTERVAL_MS);
  }

  async updateStatus(forceRefresh = false) {
    if (this.destroyed) {
      return;
    }

    try {
      const status = await this.apiClient.getStatus(forceRefresh);
      if (this.destroyed) {
        return;
      }
      this.applyStatus(status);
    } catch (error) {
      this.log.error(`Fehler beim Status-Update: ${error.message}`);
    }
  }

  /**
   * Plant eine Statusaktualisierung nach einer Änderung (Timer wird getrackt)
   */
  scheduleStatusUpdate(delay = STATUS_UPDATE_DELAY_MS) {
    if (this.destroyed) {
      return;
    }

    if (this.statusUpdateTimer) {
      clearTimeout(this.statusUpdateTimer);
    }

    this.statusUpdateTimer = setTimeout(() => {
      this.statusUpdateTimer = null;
      this.updateStatus();
    }, delay);

    if (typeof this.statusUpdateTimer.unref === 'function') {
      this.statusUpdateTimer.unref();
    }
  }

  // Cleanup beim Entfernen des Accessories / Beenden von Homebridge
  shutdown() {
    this.destroyed = true;

    if (this.pollInterval) {
      clearInterval(this.pollInterval);
      this.pollInterval = null;
    }

    if (this.statusUpdateTimer) {
      clearTimeout(this.statusUpdateTimer);
      this.statusUpdateTimer = null;
    }
  }
}

module.exports = ShellyTRVAccessory;
