const SERVICES = ["auth", "users", "routes", "operations", "paths", "gps"];

function loadConfig(env = process.env) {
  function integer(name, fallback, min, max) {
    if (env[name] === undefined) return fallback;
    const value = Number(env[name]);
    if (!/^\d+$/.test(env[name]) || !Number.isSafeInteger(value) || value < min || value > max) {
      throw new Error(`Invalid ${name}: expected integer ${min}..${max}`);
    }
    return value;
  }
  const settings = [
    ["concurrency", "CONCURRENCY", 8, 1, 1024],
    ["maxQueue", "MAX_QUEUE", 32, 0, 10000],
    ["queueTimeoutMs", "QUEUE_TIMEOUT_MS", 250, 1, 60000],
  ];
  const defaults = Object.fromEntries(settings.map(([key, suffix, fallback, min, max]) =>
    [key, integer(`ACB_POOL_${suffix}`, fallback, min, max)]));
  return Object.fromEntries(SERVICES.map((service) => [service,
    Object.fromEntries(settings.map(([key, suffix, , min, max]) =>
      [key, integer(`ACB_POOL_${service.toUpperCase()}_${suffix}`, defaults[key], min, max)])),
  ]));
}

module.exports = { SERVICES, loadConfig };
