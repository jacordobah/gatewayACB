const { loadConfig } = require("../../config/workerPool");
const { AsyncTaskPool } = require("./asyncTaskPool");

function createServicePools(config = loadConfig()) {
  return Object.fromEntries(Object.entries(config).map(([service, settings]) =>
    [service, new AsyncTaskPool(settings)]));
}

module.exports = { pools: createServicePools(), createServicePools };
