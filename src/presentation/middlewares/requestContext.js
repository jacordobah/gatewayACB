const { randomUUID } = require("node:crypto");
const { runWithSignal } = require("../../logic/utils/executionContext");

function requestContext(req, res, next) {
  const requestedId = req.get("x-correlation-id");
  req.correlationId =
    requestedId && /^[\w.-]{1,128}$/.test(requestedId) ? requestedId : randomUUID();
  res.set("x-correlation-id", req.correlationId);
  const controller = new AbortController();
  const abort = () => controller.abort(Object.assign(new Error("Client disconnected"), { code: "CLIENT_DISCONNECTED" }));
  const close = () => {
    if (!res.writableFinished) abort();
    cleanup();
  };
  const cleanup = () => {
    req.removeListener("aborted", abort);
    res.removeListener("close", close);
    res.removeListener("finish", cleanup);
  };
  req.once("aborted", abort);
  res.once("close", close);
  res.once("finish", cleanup);
  runWithSignal(controller.signal, next);
}

module.exports = requestContext;
