const test = require('node:test');
const assert = require('node:assert/strict');
const ShellyTRVAccessory = require('../src/accessory');

const Characteristic = {
  Manufacturer: 'Manufacturer',
  Model: 'Model',
  SerialNumber: 'SerialNumber',
  TargetTemperature: 'TargetTemperature',
  CurrentTemperature: 'CurrentTemperature',
  TargetHeatingCoolingState: { OFF: 0, HEAT: 1 },
  CurrentHeatingCoolingState: { OFF: 0, HEAT: 1 },
  TemperatureDisplayUnits: { CELSIUS: 0 }
};

const Service = {
  Thermostat: 'Thermostat',
  AccessoryInformation: 'AccessoryInformation'
};

class FakeCharacteristic {
  constructor(name) {
    this.name = name;
    this.value = undefined;
    this.props = {};
    this.handlers = {};
  }

  setProps(props) {
    this.props = props;
    return this;
  }

  onGet(handler) {
    this.handlers.get = handler;
    return this;
  }

  onSet(handler) {
    this.handlers.set = handler;
    return this;
  }
}

class FakeService {
  constructor(name) {
    this.name = name;
    this.characteristics = new Map();
  }

  getCharacteristic(characteristic) {
    if (!this.characteristics.has(characteristic)) {
      this.characteristics.set(characteristic, new FakeCharacteristic(characteristic));
    }
    return this.characteristics.get(characteristic);
  }

  updateCharacteristic(characteristic, value) {
    this.getCharacteristic(characteristic).value = value;
    return this;
  }

  setCharacteristic(characteristic, value) {
    this.getCharacteristic(characteristic).value = value;
    return this;
  }
}

class FakePlatformAccessory {
  constructor() {
    this.services = new Map();
  }

  getService(type) {
    return this.services.get(type);
  }

  addService(type) {
    const service = new FakeService(type);
    this.services.set(type, service);
    return service;
  }
}

function createStatus({ target = 22, enabled = true, current = 20.5, pos = 50 } = {}) {
  return {
    thermostats: [{
      target_t: { value: target, enabled },
      tmp: { value: current },
      pos
    }]
  };
}

function createFakeApiClient(status) {
  return {
    status,
    calls: [],
    async getStatus(forceRefresh = false) {
      this.calls.push(['getStatus', forceRefresh]);
      return this.status;
    },
    async setTargetTemperature(temperature) {
      this.calls.push(['setTargetTemperature', temperature]);
      this.status = createStatus({ target: temperature, enabled: true });
      return { ok: true };
    },
    async setTargetTemperatureEnabled(enabled) {
      this.calls.push(['setTargetTemperatureEnabled', enabled]);
      this.status = createStatus({
        target: this.status.thermostats[0].target_t.value,
        enabled
      });
      return { ok: true };
    }
  };
}

function createAccessory(status = createStatus()) {
  const logger = {
    info: [],
    warn: [],
    error: [],
    debug: []
  };
  const log = (message) => logger.info.push(message);
  log.warn = (message) => logger.warn.push(message);
  log.error = (message) => logger.error.push(message);
  log.debug = (message) => logger.debug.push(message);

  const api = { hap: { Service, Characteristic } };
  const accessory = new FakePlatformAccessory();
  const apiClient = createFakeApiClient(status);
  const instance = new ShellyTRVAccessory(log, accessory, { ip: '192.168.1.10' }, api, null, apiClient);
  return { instance, accessory, apiClient, logger };
}

async function flushAsync() {
  await Promise.resolve();
  await new Promise(resolve => setImmediate(resolve));
}

test('initializes characteristics from a single fresh status request', async () => {
  const { instance, accessory, apiClient } = createAccessory();

  await instance.ready;

  const thermostatService = accessory.getService(Service.Thermostat);
  assert.equal(thermostatService.getCharacteristic(Characteristic.TargetTemperature).value, 22);
  assert.equal(thermostatService.getCharacteristic(Characteristic.CurrentTemperature).value, 20.5);
  assert.equal(thermostatService.getCharacteristic(Characteristic.TargetHeatingCoolingState).value, 1);
  assert.equal(thermostatService.getCharacteristic(Characteristic.CurrentHeatingCoolingState).value, 1);
  assert.deepEqual(apiClient.calls, [['getStatus', true]]);
  assert.ok(instance.pollInterval);

  instance.shutdown();
});

test('characteristic handlers use promise-based getters and setters', async () => {
  const { instance, accessory, apiClient } = createAccessory();
  await instance.ready;

  const thermostatService = accessory.getService(Service.Thermostat);
  const targetChar = thermostatService.getCharacteristic(Characteristic.TargetTemperature);

  assert.equal(await targetChar.handlers.get(), 22);
  await targetChar.handlers.set(23.5);
  assert.ok(apiClient.calls.some(call => call[0] === 'setTargetTemperature' && call[1] === 23.5));

  instance.shutdown();
});

test('turning heating off disables target control without changing temperature', async () => {
  const { instance, apiClient } = createAccessory();
  await instance.ready;

  await instance.setTargetHeatingCoolingState(Characteristic.TargetHeatingCoolingState.OFF);

  assert.deepEqual(apiClient.calls, [
    ['getStatus', true],
    ['setTargetTemperatureEnabled', false]
  ]);

  instance.shutdown();
});

test('turning heating on restores the last known target temperature', async () => {
  const { instance, apiClient } = createAccessory();
  await instance.ready;

  // Simulate a device that still reports 5°C while disabled (e.g. old OFF mapping)
  apiClient.status = createStatus({ target: 5, enabled: false });

  await instance.setTargetHeatingCoolingState(Characteristic.TargetHeatingCoolingState.HEAT);

  const setCall = apiClient.calls.find(call => call[0] === 'setTargetTemperature');
  assert.ok(setCall);
  assert.equal(setCall[1], 22);

  instance.shutdown();
});

test('shutdown clears polling and pending timers', async () => {
  const { instance } = createAccessory();
  await instance.ready;

  await instance.setTargetTemperature(21);
  assert.ok(instance.statusUpdateTimer);

  instance.shutdown();

  assert.equal(instance.pollInterval, null);
  assert.equal(instance.statusUpdateTimer, null);
});

test('applyStatus tracks target temperature only for valid or enabled values', async () => {
  const { instance } = createAccessory();
  await instance.ready;

  instance.applyStatus(createStatus({ target: 5, enabled: false }));
  assert.equal(instance.lastTargetTemperature, 22);

  instance.applyStatus(createStatus({ target: 5, enabled: true }));
  assert.equal(instance.lastTargetTemperature, 5);

  instance.applyStatus(createStatus({ target: 19, enabled: false }));
  assert.equal(instance.lastTargetTemperature, 19);

  instance.shutdown();
});
