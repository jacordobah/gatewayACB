const test = require("node:test");
const assert = require("node:assert/strict");
const https = require("node:https");
const http = require("node:http");
const { once } = require("node:events");
const { execFileSync, spawn } = require("node:child_process");
const { mkdtempSync, readFileSync, rmSync, existsSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const { withTimeout } = require("../src/logic/utils/withTimeout");
const { runWithSignal, currentSignal } = require("../src/logic/utils/executionContext");

const tick = () => new Promise(setImmediate);

test("orchestrator timeout aborts its context and prevents subsequent work", async () => {
  let signal;
  await assert.rejects(withTimeout(async () => {
    signal = currentSignal();
    await new Promise((resolve) => signal.addEventListener("abort", resolve, { once: true }));
    signal.throwIfAborted();
    assert.fail("continued after timeout");
  }, 10), { code: "ORCHESTRATOR_TIMEOUT" });
  assert.equal(signal.aborted, true);
});

test("concurrent execution contexts remain isolated", async () => {
  const first = new AbortController();
  const second = new AbortController();
  await Promise.all([
    runWithSignal(first.signal, async () => { await tick(); assert.equal(currentSignal(), first.signal); }),
    runWithSignal(second.signal, async () => { first.abort(); await tick(); assert.equal(currentSignal().aborted, false); }),
  ]);
});

test("HTTPS pool validates certificates, bounds load and cancels queued/active calls", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "acb-pool-test-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const openssl = process.env.OPENSSL_BIN || (process.platform === "win32" && existsSync("C:/Program Files/Git/usr/bin/openssl.exe")
    ? "C:/Program Files/Git/usr/bin/openssl.exe" : "openssl");
  const certPath = join(directory, "test.crt");
  const keyPath = join(directory, "test.key");
  execFileSync(openssl, ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1", "-subj", "/CN=localhost", "-addext", "subjectAltName=DNS:localhost", "-keyout", keyPath, "-out", certPath], { stdio: "pipe" });
  let active = 0;
  let maxActive = 0;
  const server = https.createServer({ key: readFileSync(keyPath), cert: readFileSync(certPath) }, (req, res) => {
    res.setHeader("Content-Type", "application/json");
    if (req.url === "/status") return res.end(JSON.stringify({ active, maxActive }));
    if (req.url === "/fail") { res.statusCode = 503; return res.end('{"message":"unavailable"}'); }
    if (req.url === "/slow" || req.url === "/api/v1/routes") {
      active++;
      maxActive = Math.max(active, maxActive);
      res.write('{"ok":');
      const timer = setTimeout(() => res.end("true}"), 150);
      res.on("close", () => { clearTimeout(timer); active--; });
    } else res.end('{"ok":true}');
  });
  server.listen(0);
  await once(server, "listening");
  t.after(() => { server.closeAllConnections(); server.close(); });
  const port = server.address().port;
  async function child(trusted, script) {
    const child = spawn(process.execPath, ["-e", script], {
      cwd: join(__dirname, ".."),
      env: { ...process.env, NODE_EXTRA_CA_CERTS: trusted ? certPath : "", NODE_TLS_REJECT_UNAUTHORIZED: "1",
        PATHS_SERVICE_URL: `https://localhost:${port}`, AUTH_SERVICE_URL: `https://localhost:${port}`,
        ACB_POOL_CONCURRENCY: "1", ACB_POOL_MAX_QUEUE: "2", ACB_POOL_QUEUE_TIMEOUT_MS: "1000" },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let output = "";
    child.stdout.on("data", (chunk) => { output += chunk; });
    child.stderr.on("data", (chunk) => { output += chunk; });
    const [code] = await once(child, "exit");
    assert.equal(code, 0, output);
  }
  await child(false, `
    const assert = require('node:assert/strict');
    const client = require('./src/data/clients/httpClient');
    client.get('paths', '/').then(() => process.exit(1), (error) => {
      assert.equal(error.code, 'NETWORK_ERROR');
      assert.equal(require('./src/data/clients/serviceCircuits').circuits.paths.snapshot().failures, 1);
    });
  `);
  await child(true, `
    const assert = require('node:assert/strict');
    const client = require('./src/data/clients/httpClient');
    const { pools } = require('./src/data/clients/servicePools');
    const { normalizeMsError } = require('./src/logic/errors/normalizeMsError');
    const { withTimeout } = require('./src/logic/utils/withTimeout');
    const errorHandler = require('./src/presentation/middlewares/errorHandler');
    const base = 'https://localhost:${port}';
    const tick = () => new Promise(setImmediate);
    (async () => {
      assert.deepEqual(await client.get('paths', '/'), { ok: true });
      await assert.rejects(fetch('https://127.0.0.1:${port}'), /fetch failed/);
      const first = client.get('paths', '/slow');
      while (!(await (await fetch(base + '/status')).json()).active) await tick();
      const queued = client.get('paths', '/');
      const controller = new AbortController();
      const cancelled = assert.rejects(client.get('paths', '/', { signal: controller.signal }), { name: 'AbortError' });
      await assert.rejects(client.get('paths', '/'), (error) => {
        const normalized = normalizeMsError(error);
        assert.equal(normalized.code, 'GW_POOL_SATURATED');
        const res = { set(name, value) { assert.equal(value, '1'); }, status(value) { assert.equal(value, 503); return this; }, json(body) { assert.equal(body.error.code, 'GW_POOL_SATURATED'); } };
        errorHandler(normalized, { correlationId: 'test' }, res, () => assert.fail());
        return true;
      });
      controller.abort();
      await cancelled;
      await assert.rejects(client.get('paths', '/', { timeout: 10 }), { code: 'TIMEOUT' });
      assert.deepEqual(await client.get('auth', '/'), { ok: true });
      await Promise.all([first, queued]);
      assert.equal((await (await fetch(base + '/status')).json()).maxActive, 1);
      await assert.rejects(client.get('paths', '/slow', { timeout: 20 }), { code: 'TIMEOUT' });
      await assert.rejects(withTimeout(() => client.get('paths', '/slow'), 20), { code: 'ORCHESTRATOR_TIMEOUT' });
      await tick();
      assert.deepEqual(await client.get('paths', '/'), { ok: true });
      await tick();
      assert.equal(pools.paths.snapshot().active, 0);
      while ((await (await fetch(base + '/status')).json()).active) await tick();
      const { createApp } = require('./src/app');
      const gateway = createApp({ rateLimit: { max: 1000 } }).listen(0);
      await new Promise((resolve) => gateway.once('listening', resolve));
      const gatewayUrl = 'http://localhost:' + gateway.address().port;
      try {
        const held = fetch(gatewayUrl + '/api/v1/routes');
        while (!(await (await fetch(base + '/status')).json()).active) await tick();
        pools.paths.queueTimeoutMs = 10;
        const expired = await fetch(gatewayUrl + '/api/v1/routes');
        assert.equal(expired.status, 503);
        assert.equal(expired.headers.get('retry-after'), '1');
        assert.equal((await expired.json()).error.code, 'GW_POOL_QUEUE_TIMEOUT');
        pools.paths.maxQueue = 0;
        const rejected = await fetch(gatewayUrl + '/api/v1/routes', { headers: { 'x-correlation-id': 'pool-http' } });
        assert.equal(rejected.status, 503);
        assert.equal(rejected.headers.get('retry-after'), '1');
        const body = await rejected.json();
        assert.equal(body.error.code, 'GW_POOL_SATURATED');
        assert.equal(body.error.correlationId, 'pool-http');
        assert.equal(body.error.service, 'paths');
        assert.equal((await fetch(gatewayUrl + '/api/v1/health')).status, 200);
        await (await held).text();
        const { CircuitBreaker } = require('./src/data/clients/circuitBreaker');
        const { circuits } = require('./src/data/clients/serviceCircuits');
        let now = 0;
        circuits.paths = new CircuitBreaker({ failureThreshold: 2, failureGapMs: 30000, resetTimeoutMs: 15000, successThreshold: 2 }, () => now);
        await assert.rejects(client.get('paths', '/fail'), { status: 503 });
        await assert.rejects(client.get('paths', '/fail'), { status: 503 });
        const open = await fetch(gatewayUrl + '/api/v1/routes', { headers: { 'x-correlation-id': 'cb-https' } });
        assert.equal(open.status, 503);
        assert.equal(open.headers.get('retry-after'), '15');
        const openBody = await open.json();
        assert.equal(openBody.error.code, 'GW_CIRCUIT_OPEN');
        assert.equal(openBody.error.service, 'paths');
        assert.equal(openBody.error.correlationId, 'cb-https');
        assert.equal((await fetch(gatewayUrl + '/api/v1/health')).status, 200);
        assert.deepEqual(await client.get('auth', '/'), { ok: true });
        now = 15000;
        await client.get('paths', '/');
        assert.equal(circuits.paths.snapshot().state, 'HALF_OPEN');
        await client.get('paths', '/');
        assert.equal(circuits.paths.snapshot().state, 'CLOSED');
        await (await fetch(gatewayUrl + '/api/v1/routes')).text();
      } finally {
        gateway.closeAllConnections();
        await new Promise((resolve) => gateway.close(resolve));
      }
    })().catch((error) => { console.error(error); process.exitCode = 1; });
  `);
});

test("request context cancels on premature disconnect but not normal completion", async (t) => {
  const requestContext = require("../src/presentation/middlewares/requestContext");
  let observed;
  let report;
  const disconnected = new Promise((resolve) => { report = resolve; });
  const server = http.createServer((req, res) => {
    req.get = (name) => req.headers[name];
    res.set = (name, value) => res.setHeader(name, value);
    requestContext(req, res, () => {
      observed = currentSignal();
      if (req.url === "/ok") return res.end("ok");
      observed.addEventListener("abort", report, { once: true });
      res.write("started");
    });
  });
  server.listen(0);
  await once(server, "listening");
  t.after(() => { server.closeAllConnections(); server.close(); });
  const base = `http://localhost:${server.address().port}`;
  await (await fetch(base + "/ok")).text();
  assert.equal(observed.aborted, false);
  const response = await fetch(base + "/wait");
  await response.body.cancel();
  await disconnected;
  assert.equal(observed.aborted, true);
});
