const { loadConfig } = require("../../config/circuitBreaker");
const { CircuitBreaker } = require("./circuitBreaker");

function createServiceCircuits(config = loadConfig()) {
  return Object.fromEntries(Object.entries(config).map(([service, settings]) =>
    [service, new CircuitBreaker(settings)]));
}

const circuits = createServiceCircuits();

async function callWithCircuit(service, operation, { signal, timeoutError }) {
  signal.throwIfAborted();
  const permit = circuits[service].acquire();
  let outcome = "neutral";
  try {
    const result = await operation();
    signal.throwIfAborted();
    outcome = "success";
    return result;
  } catch (error) {
    if (signal.aborted) outcome = signal.reason === timeoutError ? "failure" : "neutral";
    else if (error.name === "HttpError") {
      outcome = error.status >= 500 ? "failure" : error.status >= 200 && error.status < 400 ? "success" : "neutral";
    }
    else outcome = "failure";
    throw error;
  } finally {
    permit.complete(outcome);
  }
}

module.exports = { circuits, createServiceCircuits, callWithCircuit };
