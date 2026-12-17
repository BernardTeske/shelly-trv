const test = require('node:test');
const assert = require('node:assert/strict');
const ShellyAPIClient = require('../src/api-client');

function createLogger() {
  const entries = [];
  const log = (message) => entries.push({ level: 'info', message });
  for (const level of ['warn', 'error', 'debug']) {
    log[level] = (message) => entries.push({ level, message });
  }
  log.entries = entries;
  return log;
}

function createStatus(overrides = {}) {
  return {
    thermostats: [{
      target_t: { value: 21, enabled: true },
      tmp: { value: 20.5 },
      pos: 50,
      ...overrides
    }]
  };
}

function createHttpClient(handler) {
  const calls = [];
  return {
    calls,
    get: async (url, options) => {
      calls.push({ url, options });
      return handler(url, options, calls.length);
    }
  };
}

function createClient(httpClient, alternativeIp = null) {
  const client = new ShellyAPIClient(createLogger(), '192.168.1.10', null, alternativeIp, httpClient);
  client.requestDelay = 0;
  return client;
}

test('getStatus uses cache while TTL is valid', async () => {
  const status = createStatus();
  const http = createHttpClient(async () => ({ data: status }));
  const client = createClient(http);

  const first = await client.getStatus();
  const second = await client.getStatus();

  assert.equal(http.calls.length, 1);
  assert.deepEqual(first, status);
  assert.deepEqual(second, status);
});

test('getStatus with forceRefresh bypasses a valid cache', async () => {
  const http = createHttpClient(async () => ({ data: createStatus() }));
  const client = createClient(http);

  await client.getStatus();
  await client.getStatus(true);
  await client.getStatus(true);

  assert.equal(http.calls.length, 3);
});

test('getStatus fetches again after cache TTL expired', async () => {
  const stale = createStatus({ target_t: { value: 18, enabled: true } });
  const fresh = createStatus({ target_t: { value: 22, enabled: true } });
  const http = createHttpClient(async () => ({ data: fresh }));
  const client = createClient(http);

  client.statusCache = stale;
  client.statusCacheTimestamp = Date.now() - client.statusCacheTTL - 1000;

  const result = await client.getStatus();

  assert.equal(http.calls.length, 1);
  assert.equal(result.thermostats[0].target_t.value, 22);
});

test('getStatus falls back to an expired cache when request fails', async () => {
  const stale = createStatus({ target_t: { value: 18, enabled: true } });
  const http = createHttpClient(async () => {
    const error = new Error('connect ECONNREFUSED');
    error.code = 'ECONNREFUSED';
    throw error;
  });
  const client = createClient(http);

  client.statusCache = stale;
  client.statusCacheTimestamp = Date.now() - client.statusCacheTTL - 1000;

  const result = await client.getStatus();

  assert.equal(result, stale);
  assert.ok(client.log.entries.some(entry => entry.level === 'warn' && entry.message.includes('verwende Cache')));
});

test('getStatus normalizes timeout errors when no cache exists', async () => {
  const http = createHttpClient(async () => {
    const error = new Error('timeout of 5000ms exceeded');
    error.code = 'ETIMEDOUT';
    throw error;
  });
  const client = createClient(http);

  await assert.rejects(client.getStatus(), /Timeout: Gerät antwortet nicht/);
});

test('getStatus normalizes connection errors when no cache exists', async () => {
  const http = createHttpClient(async () => {
    const error = new Error('connect ECONNREFUSED');
    error.code = 'ECONNREFUSED';
    throw error;
  });
  const client = createClient(http);

  await assert.rejects(client.getStatus(), /Gerät nicht erreichbar/);
});

test('getStatus fails over to the alternative IP for reads', async () => {
  const status = createStatus();
  const http = createHttpClient(async (url) => {
    if (url.includes('192.168.1.10')) {
      const error = new Error('connect ECONNREFUSED');
      error.code = 'ECONNREFUSED';
      throw error;
    }
    return { data: status };
  });
  const client = createClient(http, '192.168.1.11');

  const result = await client.getStatus();

  assert.deepEqual(result, status);
  assert.deepEqual(http.calls.map(call => call.url), [
    'http://192.168.1.10/status',
    'http://192.168.1.11/status'
  ]);
});

test('setTargetTemperature clamps and rounds to 0.5 degrees', async () => {
  const http = createHttpClient(async () => ({ data: { ok: true } }));
  const client = createClient(http);

  await client.setTargetTemperature(40);
  await client.setTargetTemperature(1);
  await client.setTargetTemperature(22.3);

  assert.deepEqual(http.calls.map(call => call.url), [
    'http://192.168.1.10/settings/thermostat/0?target_t_enabled=1&target_t=35',
    'http://192.168.1.10/settings/thermostat/0?target_t_enabled=1&target_t=5',
    'http://192.168.1.10/settings/thermostat/0?target_t_enabled=1&target_t=22.5'
  ]);
});

test('setTargetTemperature invalidates the cache', async () => {
  const http = createHttpClient(async () => ({ data: { ok: true } }));
  const client = createClient(http);

  client.statusCache = createStatus();
  client.statusCacheTimestamp = Date.now();

  await client.setTargetTemperature(21);

  assert.equal(client.statusCache, null);
  assert.equal(client.statusCacheTimestamp, null);
});

test('setTargetTemperature succeeds via alternative IP when main IP fails', async () => {
  const http = createHttpClient(async (url) => {
    if (url.includes('192.168.1.10')) {
      const error = new Error('timeout');
      error.code = 'ETIMEDOUT';
      throw error;
    }
    return { data: { ok: true } };
  });
  const client = createClient(http, '192.168.1.11');

  const result = await client.setTargetTemperature(21);

  assert.deepEqual(result, { ok: true });
  assert.equal(http.calls.length, 2);
  assert.ok(client.log.entries.some(entry => entry.level === 'warn' && entry.message.includes('alternative IP')));
});

test('setTargetTemperature succeeds on main IP even if alternative IP fails', async () => {
  const http = createHttpClient(async (url) => {
    if (url.includes('192.168.1.11')) {
      const error = new Error('timeout');
      error.code = 'ETIMEDOUT';
      throw error;
    }
    return { data: { ok: true } };
  });
  const client = createClient(http, '192.168.1.11');

  const result = await client.setTargetTemperature(21);

  assert.deepEqual(result, { ok: true });
  assert.equal(http.calls.length, 2);
  assert.ok(client.log.entries.some(entry => entry.level === 'warn' && entry.message.includes('alternativer IP')));
});

test('setTargetTemperatureEnabled disables without changing target temperature', async () => {
  const http = createHttpClient(async () => ({ data: { ok: true } }));
  const client = createClient(http);

  await client.setTargetTemperatureEnabled(false);

  assert.equal(http.calls.length, 1);
  assert.equal(http.calls[0].url, 'http://192.168.1.10/settings/thermostat/0?target_t_enabled=0');
  assert.ok(!http.calls[0].url.includes('target_t='));
});

test('request queue processes requests for one device serially', async () => {
  let active = 0;
  let maxActive = 0;
  const http = createHttpClient(async () => {
    active++;
    maxActive = Math.max(maxActive, active);
    await new Promise(resolve => setTimeout(resolve, 5));
    active--;
    return { data: createStatus() };
  });
  const client = createClient(http);
  client.requestDelay = 5;

  await Promise.all([
    client.getStatus(true),
    client.getStatus(true),
    client.getStatus(true)
  ]);

  assert.equal(http.calls.length, 3);
  assert.equal(maxActive, 1);
});

test('request queues of different devices run in parallel', async () => {
  let release;
  const gate = new Promise(resolve => {
    release = resolve;
  });
  const started = [];

  const makeHttp = (name) => createHttpClient(async () => {
    started.push(name);
    await gate;
    return { data: createStatus() };
  });

  const clientA = createClient(makeHttp('a'));
  const clientB = createClient(makeHttp('b'));

  const promiseA = clientA.getStatus(true);
  const promiseB = clientB.getStatus(true);

  await new Promise(resolve => setImmediate(resolve));

  assert.deepEqual(started.sort(), ['a', 'b']);

  release();
  await Promise.all([promiseA, promiseB]);
});
