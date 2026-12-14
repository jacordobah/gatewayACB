const test = require("node:test");
const assert = require("node:assert/strict");
process.env.PATHS_SERVICE_URL = "https://paths.test";
process.env.AUTH_SERVICE_URL = "https://auth.test";
const client = require("../src/data/clients/httpClient");
const { circuits } = require("../src/data/clients/serviceCircuits");
const { pools } = require("../src/data/clients/servicePools");
const { CircuitBreaker } = require("../src/data/clients/circuitBreaker");
const { withTimeout } = require("../src/logic/utils/withTimeout");
const { normalizeMsError } = require("../src/logic/errors/normalizeMsError");
const tick = () => new Promise(setImmediate);
const response = (status = 200) => ({ ok: status < 400, status, headers: new Headers({ "Content-Type": "application/json" }), json: async () => ({ ok: true }) });

function setup(t, settings = {}) {
  let now = 0;
  const config = { failureThreshold: 2, failureGapMs: 30, resetTimeoutMs: 15000, successThreshold: 2, ...settings };
  circuits.paths = new CircuitBreaker(config, () => now);
  circuits.auth = new CircuitBreaker(config, () => now);
  t.mock.method(globalThis, "fetch", async () => response());
  return { advance: (ms) => { now += ms; } };
}

test("4xx including 429 stay neutral, upstream 5xx opens with normalized Retry-After", async (t) => {
  setup(t);
  for (const status of [400, 401, 403, 404, 409, 422, 429]) {
    globalThis.fetch = async () => response(status);
    await assert.rejects(client.get("paths", "/"), { status });
  }
  assert.equal(circuits.paths.snapshot().failures, 0);
  let calls = 0;
  globalThis.fetch = async () => { calls++; return response(503); };
  await assert.rejects(client.get("paths", "/"), { status: 503 });
  await assert.rejects(client.get("paths", "/"), { status: 503 });
  await assert.rejects(client.get("paths", "/"), (error) => {
    const normalized = normalizeMsError(error, { correlationId: "circuit-test" });
    assert.equal(normalized.code, "GW_CIRCUIT_OPEN");
    assert.equal(normalized.status, 503);
    assert.equal(normalized.upstreamHeaders["Retry-After"], "15");
    assert.equal(normalized.service, "paths");
    assert.equal(normalized.correlationId, "circuit-test");
    return true;
  });
  assert.equal(calls, 2);
  globalThis.fetch = async () => response();
  assert.deepEqual(await client.get("auth", "/"), { ok: true });
});

test("queued calls recheck circuit after a failing active call; fast failures skip pool", async (t) => {
  setup(t, { failureThreshold: 1 });
  const original = pools.paths.concurrency;
  pools.paths.concurrency = 1;
  t.after(() => { pools.paths.concurrency = original; });
  const gate = Promise.withResolvers();
  let calls = 0;
  globalThis.fetch = async () => { calls++; return gate.promise; };
  const first = assert.rejects(client.get("paths", "/"), { status: 503 });
  await tick();
  const second = assert.rejects(client.get("paths", "/"), { code: "GW_CIRCUIT_OPEN" });
  gate.resolve(response(503));
  await Promise.all([first, second]);
  const before = pools.paths.snapshot();
  await assert.rejects(client.get("paths", "/"), { code: "GW_CIRCUIT_OPEN" });
  assert.deepEqual(pools.paths.snapshot(), before);
  assert.equal(calls, 1);
});

test("network/TLS errors count, local serialization and queue failures do not", async (t) => {
  setup(t);
  const circular = {}; circular.self = circular;
  await assert.rejects(client.post("paths", "/", circular));
  assert.equal(circuits.paths.snapshot().failures, 0);
  const original = { concurrency: pools.paths.concurrency, maxQueue: pools.paths.maxQueue };
  Object.assign(pools.paths, { concurrency: 1, maxQueue: 0 });
  t.after(() => Object.assign(pools.paths, original));
  const gate = Promise.withResolvers();
  globalThis.fetch = async () => gate.promise;
  const active = client.get("paths", "/");
  await tick();
  await assert.rejects(client.get("paths", "/"), { code: "GW_POOL_SATURATED" });
  assert.equal(circuits.paths.snapshot().failures, 0);
  gate.resolve(response());
  await active;
  globalThis.fetch = async () => { throw new TypeError("TLS handshake failed"); };
  await assert.rejects(client.get("paths", "/"), { code: "NETWORK_ERROR" });
  assert.equal(circuits.paths.snapshot().failures, 1);
});

test("active timeout counts; queued timeout and external cancellation do not", async (t) => {
  setup(t);
  globalThis.fetch = async (_, { signal }) => new Promise((_, reject) => {
    signal.addEventListener("abort", () => reject(signal.reason), { once: true });
  });
  const original = { concurrency: pools.paths.concurrency, queueTimeoutMs: pools.paths.queueTimeoutMs };
  Object.assign(pools.paths, { concurrency: 1, queueTimeoutMs: 1000 });
  t.after(() => Object.assign(pools.paths, original));
  const controller = new AbortController();
  const active = assert.rejects(client.get("paths", "/", { signal: controller.signal }), { name: "AbortError" });
  await tick();
  await assert.rejects(client.get("paths", "/", { timeout: 10 }), { code: "TIMEOUT" });
  controller.abort();
  await active;
  assert.equal(circuits.paths.snapshot().failures, 0);
  await assert.rejects(withTimeout(() => client.get("paths", "/"), 10), { code: "ORCHESTRATOR_TIMEOUT" });
  await tick();
  assert.equal(circuits.paths.snapshot().failures, 0);
  await assert.rejects(client.get("paths", "/", { timeout: 10 }), { code: "TIMEOUT" });
  assert.equal(circuits.paths.snapshot().failures, 1);
});

test("only one half-open probe runs; cancellation releases it without declaring recovery", async (t) => {
  const { advance } = setup(t, { failureThreshold: 1 });
  globalThis.fetch = async () => response(500);
  await assert.rejects(client.get("paths", "/"));
  advance(15000);
  const controller = new AbortController();
  globalThis.fetch = async (_, { signal }) => new Promise((_, reject) => {
    signal.addEventListener("abort", () => reject(signal.reason), { once: true });
  });
  const probe = assert.rejects(client.get("paths", "/", { signal: controller.signal }), { name: "AbortError" });
  await tick();
  await assert.rejects(client.get("paths", "/"), { code: "GW_CIRCUIT_OPEN" });
  controller.abort();
  await probe;
  assert.equal(circuits.paths.snapshot().probeActive, false);
  assert.equal(circuits.paths.snapshot().state, "HALF_OPEN");
  globalThis.fetch = async () => response();
  await client.get("paths", "/");
  await client.get("paths", "/");
  assert.equal(circuits.paths.snapshot().state, "CLOSED");
});
