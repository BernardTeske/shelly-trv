const axios = require('axios');

class ShellyAPIClient {
  constructor(log, ipAddress, platform, alternativeIpAddress = null, httpClient = axios) {
    this.log = log;
    this.ipAddress = ipAddress;
    this.alternativeIpAddress = alternativeIpAddress;
    this.baseURL = `http://${ipAddress}`;
    this.alternativeBaseURL = alternativeIpAddress ? `http://${alternativeIpAddress}` : null;
    this.timeout = 5000; // 5 Sekunden Timeout
    this.platform = platform;
    this.httpClient = httpClient;

    // Cache für Status-Abfragen (TTL liegt unter dem 30s-Polling-Intervall,
    // damit Getter gecachte Daten nutzen und Polling trotzdem frisch abfragt)
    this.statusCache = null;
    this.statusCacheTimestamp = null;
    this.statusCacheTTL = 25000; // 25 Sekunden

    // Request-Queue pro Gerät: Requests an dasselbe Gerät werden seriell mit
    // einer kurzen Pause abgearbeitet, verschiedene Geräte laufen parallel.
    this.requestQueue = [];
    this.processingQueue = false;
    this.requestDelay = 500; // 500ms Verzögerung zwischen Requests
  }

  /**
   * Fügt eine Request-Funktion zur gerätespezifischen Queue hinzu
   * @param {Function} requestFn - Async Funktion, die den Request ausführt
   * @returns {Promise} - Promise, das mit dem Request-Ergebnis resolved wird
   */
  queueRequest(requestFn) {
    return new Promise((resolve, reject) => {
      this.requestQueue.push({
        fn: requestFn,
        resolve,
        reject
      });
      this.processQueue();
    });
  }

  /**
   * Verarbeitet die Request-Queue dieses Geräts nacheinander
   */
  async processQueue() {
    if (this.processingQueue || this.requestQueue.length === 0) {
      return;
    }

    this.processingQueue = true;

    while (this.requestQueue.length > 0) {
      const item = this.requestQueue.shift();

      try {
        const result = await item.fn();
        item.resolve(result);
      } catch (error) {
        item.reject(error);
      }

      // Verzögerung zwischen Requests (außer beim letzten)
      if (this.requestQueue.length > 0) {
        await new Promise(resolve => setTimeout(resolve, this.requestDelay));
      }
    }

    this.processingQueue = false;
  }

  /**
   * Prüft ob der Cache noch gültig ist
   * @returns {boolean}
   */
  isCacheValid() {
    if (!this.statusCache || !this.statusCacheTimestamp) {
      return false;
    }
    const now = Date.now();
    return (now - this.statusCacheTimestamp) < this.statusCacheTTL;
  }

  /**
   * Führt einen GET-Request aus: erst Haupt-IP, bei Fehler alternative IP
   * @param {string} path - Pfad inkl. Query, z.B. /status
   * @returns {Promise<Object>} Axios-Response
   */
  async _getFromDevice(path) {
    const targets = [
      { baseURL: this.baseURL, ip: this.ipAddress }
    ];
    if (this.alternativeBaseURL) {
      targets.push({ baseURL: this.alternativeBaseURL, ip: this.alternativeIpAddress });
    }

    let firstError = null;

    for (let i = 0; i < targets.length; i++) {
      const target = targets[i];
      try {
        return await this.httpClient.get(`${target.baseURL}${path}`, {
          timeout: this.timeout
        });
      } catch (error) {
        if (i === 0) {
          firstError = error;
        }
        if (i < targets.length - 1) {
          this.log.warn(`Haupt-IP ${this.ipAddress} nicht erreichbar, versuche alternative IP ${this.alternativeIpAddress}: ${error.message}`);
        }
      }
    }

    throw firstError;
  }

  /**
   * Sendet einen schreibenden Request an beide IPs (falls konfiguriert).
   * Erfolgreich, wenn mindestens eine IP antwortet; die Haupt-IP wird bevorzugt.
   * @param {string} path - Pfad inkl. Query
   * @returns {Promise<Object>} Axios-Response
   */
  async _writeToBothDevices(path) {
    const requests = [
      this.httpClient.get(`${this.baseURL}${path}`, {
        timeout: this.timeout
      })
    ];

    if (this.alternativeBaseURL) {
      requests.push(
        this.httpClient.get(`${this.alternativeBaseURL}${path}`, {
          timeout: this.timeout
        })
      );
    }

    const results = await Promise.allSettled(requests);
    const mainResult = results[0];
    const alternativeResult = results[1];

    if (mainResult.status === 'fulfilled') {
      if (alternativeResult && alternativeResult.status === 'rejected') {
        this.log.warn(`Fehler beim Setzen an alternativer IP ${this.alternativeIpAddress}: ${alternativeResult.reason.message}`);
      }
      return mainResult.value;
    }

    if (alternativeResult && alternativeResult.status === 'fulfilled') {
      this.log.warn(`Haupt-IP ${this.ipAddress} fehlgeschlagen, verwende alternative IP ${this.alternativeIpAddress}: ${mainResult.reason.message}`);
      return alternativeResult.value;
    }

    throw mainResult.reason;
  }

  /**
   * Wandelt Request-Fehler in einheitliche Fehlermeldungen um und loggt sie
   * @param {Error} error - Ursprünglicher Fehler
   * @param {string} action - Beschreibung der Aktion für Logs
   * @returns {Error}
   */
  _handleRequestError(error, action) {
    const code = error && error.code;

    if (code === 'ECONNABORTED' || code === 'ETIMEDOUT') {
      this.log.error(`Timeout beim ${action} von ${this.ipAddress}`);
      return new Error('Timeout: Gerät antwortet nicht');
    }

    if (['ENOTFOUND', 'ECONNREFUSED', 'EHOSTUNREACH', 'ENETUNREACH', 'ECONNRESET'].includes(code)) {
      this.log.error(`Gerät nicht erreichbar: ${this.ipAddress}`);
      return new Error('Gerät nicht erreichbar');
    }

    this.log.error(`Fehler beim ${action}: ${error.message}`);
    return error instanceof Error ? error : new Error(String(error));
  }

  /**
   * Interne Methode zum Abrufen des Status (ohne Queue)
   * @param {boolean} forceRefresh - Erzwingt eine neue Abfrage, auch wenn Cache gültig ist
   * @returns {Promise<Object>} Status-Objekt
   */
  async _getStatusInternal(forceRefresh = false) {
    // Prüfe Cache, wenn nicht erzwungen
    if (!forceRefresh && this.isCacheValid()) {
      return this.statusCache;
    }

    const response = await this._getFromDevice('/status');

    if (response.data) {
      // Aktualisiere Cache
      this.statusCache = response.data;
      this.statusCacheTimestamp = Date.now();
      // Nur bei forceRefresh loggen, um Traffic zu reduzieren
      if (forceRefresh) {
        this.log.debug(`Status vom Gerät abgerufen und Cache aktualisiert für ${this.ipAddress}`);
      }
      return response.data;
    }
    throw new Error('Keine Daten in der Antwort erhalten');
  }

  /**
   * Ruft den aktuellen Status des Shelly TRV ab (mit Cache und Queue)
   * @param {boolean} forceRefresh - Erzwingt eine neue Abfrage, auch wenn Cache gültig ist
   * @returns {Promise<Object>} Status-Objekt mit temp, target_pos, valve_pos, etc.
   */
  async getStatus(forceRefresh = false) {
    // Prüfe Cache zuerst (kein Request nötig)
    if (!forceRefresh && this.isCacheValid()) {
      return this.statusCache;
    }

    try {
      return await this.queueRequest(() => this._getStatusInternal(forceRefresh));
    } catch (error) {
      // Wenn ein (auch abgelaufener) Cache vorhanden ist, verwende ihn als Fallback
      if (this.statusCache) {
        this.log.warn(`Status-Request fehlgeschlagen, verwende Cache für ${this.ipAddress}: ${error.message}`);
        return this.statusCache;
      }

      throw this._handleRequestError(error, 'Abrufen des Status');
    }
  }

  /**
   * Invalidiert den Cache (z.B. nach einer Änderung)
   */
  invalidateCache() {
    this.statusCache = null;
    this.statusCacheTimestamp = null;
    this.log.debug(`Cache invalidiert für ${this.ipAddress}`);
  }

  /**
   * Ruft die Einstellungen des Shelly TRV ab
   * @returns {Promise<Object>} Settings-Objekt
   */
  async getSettings() {
    try {
      return await this.queueRequest(async () => {
        const response = await this._getFromDevice('/settings');

        if (response.data) {
          return response.data;
        }
        throw new Error('Keine Daten in der Antwort erhalten');
      });
    } catch (error) {
      throw this._handleRequestError(error, 'Abrufen der Einstellungen');
    }
  }

  /**
   * Interne Methode für Thermostat-Einstellungen (ohne Queue)
   * @param {string} query - Query-String, z.B. target_t_enabled=1&target_t=21
   * @param {string} successMessage - Log-Nachricht bei Erfolg
   * @param {string} failureMessage - Fehler, falls keine Daten zurückkommen
   * @returns {Promise<Object>}
   */
  async _setThermostatSettingsInternal(query, successMessage, failureMessage) {
    const response = await this._writeToBothDevices(`/settings/thermostat/0?${query}`);

    if (!response || !response.data) {
      throw new Error(failureMessage);
    }

    this.log(successMessage);

    // Cache invalidieren, da sich der Status geändert hat
    this.invalidateCache();

    return response.data;
  }

  /**
   * Interne Methode zum Setzen der Temperatur (ohne Queue)
   * Sendet den Request an beide IPs, falls alternative IP konfiguriert ist
   * @param {number} temperature - Temperatur in Grad Celsius
   * @returns {Promise<Object>}
   */
  async _setTargetTemperatureInternal(temperature) {
    const successMessage = this.alternativeIpAddress
      ? `Target Temperature erfolgreich gesetzt: ${temperature}°C (Haupt: ${this.ipAddress}, Alternativ: ${this.alternativeIpAddress})`
      : `Target Temperature erfolgreich gesetzt: ${temperature}°C`;

    return this._setThermostatSettingsInternal(
      `target_t_enabled=1&target_t=${temperature}`,
      successMessage,
      'Fehler beim Setzen der Temperatur am Hauptgerät'
    );
  }

  /**
   * Setzt die Zieltemperatur des Thermostats
   * @param {number} temperature - Temperatur in Grad Celsius (z.B. 20.5)
   * @returns {Promise<Object>}
   */
  async setTargetTemperature(temperature) {
    // Stelle sicher, dass Temperatur im gültigen Bereich ist (5-35°C)
    const clampedTemp = Math.max(5, Math.min(35, Math.round(temperature * 2) / 2)); // Runden auf 0.5

    try {
      return await this.queueRequest(() => this._setTargetTemperatureInternal(clampedTemp));
    } catch (error) {
      throw this._handleRequestError(error, 'Setzen der Target Temperature');
    }
  }

  /**
   * Aktiviert oder deaktiviert die Zieltemperatursteuerung, ohne die
   * Solltemperatur zu verändern (target_t_enabled=0/1)
   * @param {boolean} enabled
   * @returns {Promise<Object>}
   */
  async setTargetTemperatureEnabled(enabled) {
    const action = 'Setzen des Thermostat-Status';
    const message = enabled
      ? `Thermostat aktiviert für ${this.ipAddress}`
      : `Thermostat deaktiviert für ${this.ipAddress}`;

    try {
      return await this.queueRequest(() => this._setThermostatSettingsInternal(
        `target_t_enabled=${enabled ? 1 : 0}`,
        message,
        'Fehler beim Setzen des Thermostat-Status'
      ));
    } catch (error) {
      throw this._handleRequestError(error, action);
    }
  }
}

module.exports = ShellyAPIClient;
