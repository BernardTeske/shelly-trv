const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const accessoryPath = require.resolve('../src/accessory');
const platformPath = require.resolve('../src/platform');

function loadPlatform(FakeAccessory) {
  const originalCacheEntry = require.cache[accessoryPath];
  require.cache[accessoryPath] = {
    id: accessoryPath,
    filename: accessoryPath,
    loaded: true,
    exports: FakeAccessory
  };
  delete require.cache[platformPath];
  const Platform = require('../src/platform');
  if (originalCacheEntry) {
    require.cache[accessoryPath] = originalCacheEntry;
  } else {
    delete require.cache[accessoryPath];
  }
  return Platform;
}

function createApi() {
  const registered = [];
  const unregistered = [];
  const events = {};

  class PlatformAccessory {
    constructor(displayName, UUID) {
      this.displayName = displayName;
      this.UUID = UUID;
    }
  }

  return {
    hap: { uuid: { generate: value => `uuid-${value}` } },
    platformAccessory: PlatformAccessory,
    registerPlatformAccessories(pluginName, platformName, accessories) {
      registered.push(...accessories);
    },
    unregisterPlatformAccessories(pluginName, platformName, accessories) {
      unregistered.push(...accessories);
    },
    updatePlatformAccessories() {},
    on(event, handler) {
      events[event] = handler;
    },
    events,
    registered,
    unregistered
  };
}

function createLogger() {
  const warnings = [];
  const log = () => {};
  log.warn = (message) => warnings.push(message);
  log.error = () => {};
  log.debug = () => {};
  log.warnings = warnings;
  return log;
}

test('registers configured accessories once and removes stale cached accessories', async () => {
  const created = [];
  class FakeAccessory {
    constructor(log, accessory, config, api, platform) {
      this.accessory = accessory;
      this.config = config;
      this.shutdownCount = 0;
      created.push(this);
    }

    shutdown() {
      this.shutdownCount++;
    }
  }

  const Platform = loadPlatform(FakeAccessory);
  const log = createLogger();
  const api = createApi();
  const platform = new Platform(log, {
    devices: [{ name: 'Wohnzimmer', ip: '192.168.1.10' }]
  }, api);

  const stale = { UUID: 'uuid-192.168.1.99', displayName: 'Alt' };
  const staleInstance = { shutdownCount: 0, shutdown() { this.shutdownCount++; } };
  platform.configureAccessory(stale);
  platform.accessoryInstances.set(stale.UUID, staleInstance);

  api.events.didFinishLaunching();

  assert.equal(created.length, 1);
  assert.equal(api.registered.length, 1);
  assert.equal(api.registered[0].UUID, 'uuid-192.168.1.10');
  assert.equal(api.unregistered.length, 1);
  assert.equal(api.unregistered[0], stale);
  assert.equal(staleInstance.shutdownCount, 1);
  assert.ok(!platform.accessories.has(stale.UUID));
  assert.ok(platform.accessories.has('uuid-192.168.1.10'));

  api.events.shutdown();
  assert.equal(created[0].shutdownCount, 1);
  assert.equal(platform.accessoryInstances.size, 0);

  delete require.cache[platformPath];
});

test('ignores duplicate device entries with the same UUID', async () => {
  const created = [];
  class FakeAccessory {
    constructor(log, accessory, config) {
      this.config = config;
      created.push(this);
    }

    shutdown() {}
  }

  const Platform = loadPlatform(FakeAccessory);
  const log = createLogger();
  const api = createApi();
  const platform = new Platform(log, {
    devices: [
      { name: 'Erster', ip: '192.168.1.10' },
      { name: 'Doppelt', ip: '192.168.1.10' }
    ]
  }, api);

  api.events.didFinishLaunching();

  assert.equal(created.length, 1);
  assert.equal(api.registered.length, 1);
  assert.ok(log.warnings.some(warning => warning.includes('Doppelte Gerätekonfiguration')));

  api.events.shutdown();
  delete require.cache[platformPath];
});
