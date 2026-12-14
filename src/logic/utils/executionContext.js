const { AsyncLocalStorage } = require("node:async_hooks");

const storage = new AsyncLocalStorage();
function currentSignal() {
  return storage.getStore()?.signal;
}
function runWithSignal(signal, work) {
  const parent = currentSignal();
  return storage.run({ signal: parent ? AbortSignal.any([parent, signal]) : signal }, work);
}
function throwIfCancelled() {
  currentSignal()?.throwIfAborted();
}

module.exports = { currentSignal, runWithSignal, throwIfCancelled };
