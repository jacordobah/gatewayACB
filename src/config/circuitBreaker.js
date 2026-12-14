const { SERVICES } = require("./workerPool");

function loadConfig(env = process.env) {
  function integer(name, fallback, max) {
    if (env[name] === undefined) return fallback;
    const value = Number(env[name]);
    if (!/^\d+$/.test(env[name]) || !Number.isSafeInteger(value) || value < 1 || value > max) {
      throw new Error(`Invalid ${name}: expected integer 1..${max}`);
    }
    return value;
  }
  const settings = [
    ["failureThreshold", "FAILURE_THRESHOLD", 5, 1000],
    ["failureGapMs", "FAILURE_GAP_MS", 30000, 3600000],
    ["resetTimeoutMs", "RESET_TIMEOUT_MS", 15000, 3600000],
    ["successThreshold", "SUCCESS_THRESHOLD", 2, 1000],
  ];
  const defaults = Object.fromEntries(settings.map(([key, suffix, fallback, max]) =>
    [key, integer(`ACB_CB_${suffix}`, fallback, max)]));
  return Object.fromEntries(SERVICES.map((service) => [service,
    Object.fromEntries(settings.map(([key, suffix, , max]) =>
      [key, integer(`ACB_CB_${service.toUpperCase()}_${suffix}`, defaults[key], max)])),
  ]));
}

module.exports = { loadConfig };
