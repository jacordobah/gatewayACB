const test = require("node:test");
const assert = require("node:assert/strict");
const { CircuitBreaker } = require("../src/data/clients/circuitBreaker");
const { loadConfig } = require("../src/config/circuitBreaker");

function harness(extra = {}) {
  let now = 0;
  const circuit = new CircuitBreaker({ failureThreshold: 2, failureGapMs: 30, resetTimeoutMs: 15, successThreshold: 2, ...extra }, () => now);
  return { circuit, advance: (ms) => { now += ms; } };
}
function result(circuit, outcome) { circuit.acquire().complete(outcome); }

test("opens at threshold, fails fast and recovers with sequential probes", () => {
  const { circuit, advance } = harness();
  result(circuit, "failure");
  result(circuit, "failure");
  assert.equal(circuit.snapshot().state, "OPEN");
  assert.throws(() => circuit.acquire(), { code: "GW_CIRCUIT_OPEN", retryAfter: 1 });
  advance(15);
  const probe = circuit.acquire();
  assert.throws(() => circuit.acquire(), { code: "GW_CIRCUIT_OPEN" });
  probe.complete("success");
  assert.equal(circuit.snapshot().state, "HALF_OPEN");
  result(circuit, "success");
  assert.equal(circuit.snapshot().state, "CLOSED");
});

test("success and maximum gap reset failure sequence; neutral does not count", () => {
  const { circuit, advance } = harness();
  result(circuit, "failure");
  result(circuit, "neutral");
  advance(31);
  result(circuit, "failure");
  assert.equal(circuit.snapshot().failures, 1);
  result(circuit, "success");
  assert.equal(circuit.snapshot().failures, 0);
});

test("stale completions cannot close or reopen a newer circuit generation", () => {
  const { circuit, advance } = harness();
  const oldSuccess = circuit.acquire();
  const oldFailure = circuit.acquire();
  result(circuit, "failure");
  result(circuit, "failure");
  oldSuccess.complete("success");
  assert.equal(circuit.snapshot().state, "OPEN");
  advance(15);
  result(circuit, "success");
  result(circuit, "success");
  oldFailure.complete("failure");
  oldFailure.complete("failure");
  assert.equal(circuit.snapshot().failures, 0);
});

test("cancelled/neutral probe releases permit, failed probe reopens", () => {
  const { circuit, advance } = harness({ failureThreshold: 1 });
  result(circuit, "failure");
  advance(15);
  result(circuit, "neutral");
  assert.equal(circuit.snapshot().probeActive, false);
  result(circuit, "success");
  result(circuit, "neutral");
  assert.equal(circuit.snapshot().successes, 0);
  result(circuit, "failure");
  assert.equal(circuit.snapshot().state, "OPEN");
});

test("retry-after reflects remaining cooldown; circuits are isolated", () => {
  const { circuit, advance } = harness({ failureThreshold: 1, resetTimeoutMs: 15000 });
  result(circuit, "failure");
  advance(1200);
  assert.throws(() => circuit.check(), { retryAfter: 14 });
  assert.doesNotThrow(() => harness().circuit.acquire());
});

test("validates global and service-specific configuration", () => {
  const config = loadConfig({ ACB_CB_FAILURE_THRESHOLD: "3", ACB_CB_GPS_FAILURE_THRESHOLD: "7" });
  assert.equal(config.paths.failureThreshold, 3);
  assert.equal(config.gps.failureThreshold, 7);
  assert.equal(config.auth.resetTimeoutMs, 15000);
  for (const value of ["", "0", "-1", "1.5", "Infinity", "1001"]) {
    assert.throws(() => loadConfig({ ACB_CB_FAILURE_THRESHOLD: value }));
  }
});
