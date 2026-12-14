const { runWithSignal, currentSignal } = require("./executionContext");

async function withTimeout(work, ms, { label = "orquestador" } = {}) {
  const controller = new AbortController();
  const error = Object.assign(new Error(`Timeout total del caso de uso: ${label} (${ms}ms)`), {
    name: "OrchestratorTimeoutError", code: "ORCHESTRATOR_TIMEOUT", timeoutMs: ms, label,
  });
  const timer = setTimeout(() => controller.abort(error), ms);
  try {
    return await runWithSignal(controller.signal, async () => {
      const signal = currentSignal();
      signal.throwIfAborted();
      let onAbort;
      const aborted = new Promise((_, reject) => {
        onAbort = () => reject(signal.reason);
        signal.addEventListener("abort", onAbort, { once: true });
      });
      try {
        const result = await Promise.race([Promise.resolve().then(work), aborted]);
        signal.throwIfAborted();
        return result;
      } finally {
        signal.removeEventListener("abort", onAbort);
      }
    });
  } finally {
    clearTimeout(timer);
  }
}

module.exports = { withTimeout };
