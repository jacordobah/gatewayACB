const test = require("node:test");
const assert = require("node:assert/strict");
const { AsyncTaskPool } = require("../src/data/clients/asyncTaskPool");
const { loadConfig } = require("../src/config/workerPool");
const deferred = () => Promise.withResolvers();
const tick = () => new Promise(setImmediate);
const pool = (extra = {}) => new AsyncTaskPool({ concurrency: 1, maxQueue: 2, queueTimeoutMs: 1000, ...extra });

test("pool bounds concurrency, queue and FIFO", async () => {
  const p = pool();
  const gate = deferred();
  const order = [];
  const first = p.run(() => gate.promise);
  const second = p.run(() => order.push(2));
  const third = p.run(() => order.push(3));
  await assert.rejects(p.run(() => assert.fail()), { code: "GW_POOL_SATURATED" });
  assert.equal(p.snapshot().active, 1);
  assert.equal(p.snapshot().queued, 2);
  gate.resolve();
  await Promise.all([first, second, third]);
  await tick();
  assert.deepEqual(order, [2, 3]);
  assert.equal(p.snapshot().active, 0);
});

test("queued expiration and cancellation never execute tasks", async () => {
  const p = pool({ queueTimeoutMs: 15 });
  const gate = deferred();
  const first = p.run(() => gate.promise);
  const controller = new AbortController();
  const cancelled = assert.rejects(p.run(() => assert.fail(), { signal: controller.signal }), { name: "AbortError" });
  controller.abort();
  await cancelled;
  await assert.rejects(p.run(() => assert.fail()), { code: "GW_POOL_QUEUE_TIMEOUT" });
  gate.resolve();
  await first;
});

test("active cancellation retains slot until task settles; other pool is independent", async () => {
  const p = pool({ maxQueue: 0 });
  const gate = deferred();
  const controller = new AbortController();
  const first = p.run(() => gate.promise, { signal: controller.signal });
  await tick();
  controller.abort();
  await assert.rejects(p.run(() => 2), { code: "GW_POOL_SATURATED" });
  assert.equal(await pool().run(() => 3), 3);
  gate.resolve();
  await first;
  await tick();
  await assert.rejects(p.run(() => { throw new Error("failure"); }), /failure/);
  await tick();
  assert.equal(await p.run(() => 4), 4);
});

test("close rejects pending work; aborted input does not execute", async () => {
  const p = pool();
  const gate = deferred();
  const first = p.run(() => gate.promise);
  const pending = assert.rejects(p.run(() => assert.fail()), { code: "GW_POOL_SATURATED" });
  p.close();
  await pending;
  gate.resolve();
  await first;
  await assert.rejects(pool().run(() => assert.fail(), { signal: AbortSignal.abort() }), { name: "AbortError" });
});

test("synthetic burst respects concurrency and cancellation/release races", async () => {
  const p = pool({ concurrency: 3, maxQueue: 100 });
  let active = 0;
  let maximum = 0;
  const jobs = Array.from({ length: 100 }, (_, index) => {
    const controller = new AbortController();
    const result = p.run(async () => {
      active++;
      maximum = Math.max(maximum, active);
      await tick();
      active--;
      controller.signal.throwIfAborted();
      return index;
    }, { signal: controller.signal });
    if (index % 2 === 0) queueMicrotask(() => controller.abort());
    return result;
  });
  await Promise.allSettled(jobs);
  assert.ok(maximum <= 3);
  assert.equal(p.snapshot().active, 0);
  assert.equal(p.snapshot().queued, 0);
  assert.equal(p.snapshot().completed + p.snapshot().cancelled, 100);
  assert.equal(await p.run(() => 1), 1);
});

test("expired queued work is rejected even before its timer callback runs", async () => {
  const p = pool({ queueTimeoutMs: 5 });
  const gate = deferred();
  const first = p.run(() => gate.promise);
  const queued = assert.rejects(p.run(() => assert.fail()), { code: "GW_POOL_QUEUE_TIMEOUT" });
  const limit = performance.now() + 10;
  while (performance.now() < limit) {}
  gate.resolve();
  await Promise.all([first, queued]);
  assert.equal(p.snapshot().active, 0);
});

test("configuration validates globals and per-service overrides", () => {
  const config = loadConfig({ ACB_POOL_CONCURRENCY: "2", ACB_POOL_AUTH_CONCURRENCY: "1", ACB_POOL_MAX_QUEUE: "0" });
  assert.equal(config.auth.concurrency, 1);
  assert.equal(config.paths.concurrency, 2);
  assert.equal(config.gps.maxQueue, 0);
  for (const value of ["", "-1", "1.2", "Infinity", "1025"]) {
    assert.throws(() => loadConfig({ ACB_POOL_CONCURRENCY: value }));
  }
});
