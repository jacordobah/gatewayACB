const services = require("../../config/services");
const timeouts = require("../../config/timeouts");
const { pools } = require("./servicePools");
const { circuits, callWithCircuit } = require("./serviceCircuits");
const { currentSignal } = require("../../logic/utils/executionContext");

class HttpError extends Error {
  constructor(message, status, service, body, extra = {}) {
    super(message);
    this.name = "HttpError";
    this.status = status;
    this.service = service;
    this.body = body;
    this.code = extra.code || null;
    this.durationMs = extra.durationMs || null;
    this.upstreamCode = extra.upstreamCode || null;
    this.upstreamHeaders = extra.upstreamHeaders || null;
  }
}

function getBaseUrl(service) {
  const baseUrl = services[service];
  if (!baseUrl) {
    throw new HttpError(
      `URL base no definida para el microservicio "${service}". Verifica src/config/services.js y tus variables de entorno.`,
      undefined,
      service,
      null,
      { code: "SERVICE_NOT_CONFIGURED" }
    );
  }
  return baseUrl.replace(/\/$/, "");
}

function getTimeoutForService(service) {
  if (timeouts.perService && timeouts.perService[service] !== undefined) {
    return timeouts.perService[service];
  }
  if (timeouts.defaults && timeouts.defaults.call !== undefined) {
    return timeouts.defaults.call;
  }
  return 10000;
}

// Go responde los errores como {"error":"position_expired"}. Solo se expone
// como codigo del gateway para GPS; los demas servicios conservan su formato.
function extractUpstreamCode(service, body) {
  if (service !== "gps" || !body || typeof body !== "object") {
    return null;
  }
  const candidate = typeof body.error === "string" ? body.error : body.code;
  if (typeof candidate !== "string" || !/^[a-z0-9_]+$/.test(candidate)) {
    return null;
  }
  return candidate;
}

function pickUpstreamHeaders(headers) {
  const result = {};
  for (const name of ["Retry-After", "WWW-Authenticate"]) {
    const value = headers.get(name);
    if (value) {
      result[name] = value;
    }
  }
  return Object.keys(result).length > 0 ? result : null;
}

async function request(service, path, options = {}) {
  const start = Date.now();
  const baseUrl = getBaseUrl(service);
  const normalizedPath = path.startsWith("/") ? path : `/${path}`;
  const url = new URL(`${baseUrl}${normalizedPath}`);
  const query = options.query;
  if (query && typeof query === "object") {
    for (const [key, value] of Object.entries(query)) {
      const values = Array.isArray(value) ? value : [value];
      for (const item of values) {
        if (item !== undefined && item !== null) {
          url.searchParams.append(key, String(item));
        }
      }
    }
  }

  const controller = new AbortController();
  const timeout = options.timeout ?? getTimeoutForService(service);
  const timeoutError = new HttpError("Timeout de solicitud al microservicio", 408, service, null, { code: "TIMEOUT" });
  const deadline = performance.now() + timeout;
  const timeoutId = setTimeout(() => controller.abort(timeoutError), timeout);
  const signal = AbortSignal.any([controller.signal, options.signal, currentSignal()].filter(Boolean));

  try {
    signal.throwIfAborted();
    circuits[service].check();
    return await pools[service].run(async () => {
      if (performance.now() >= deadline) controller.abort(timeoutError);
      signal.throwIfAborted();
      const headers = { ...(options.headers || {}) };
      const hasContentType = Object.keys(headers).some(
        (key) => key.toLowerCase() === "content-type"
      );
      if (!hasContentType) {
        headers["Content-Type"] = "application/json";
      }

      const {
        timeout: _timeout,
        query: _query,
        fullResponse: _fullResponse,
        ...requestOptions
      } = options;
      const fetchOptions = {
        ...requestOptions,
        method: options.method || "GET",
        headers,
        signal,
      };

      if (options.body !== undefined && options.body !== null) {
        const isFormData =
          typeof FormData !== "undefined" && options.body instanceof FormData;
        const isBinary =
          Buffer.isBuffer(options.body) ||
          options.body instanceof ArrayBuffer ||
          ArrayBuffer.isView(options.body);
        if (typeof options.body === "object" && !isFormData && !isBinary) {
          fetchOptions.body = JSON.stringify(options.body);
        } else {
          fetchOptions.body = options.body;
        }
      }

      return callWithCircuit(service, async () => {
        const res = await fetch(url, fetchOptions);
        const contentType = res.headers.get("content-type") || "";
        let body = null;
        if (contentType.includes("application/json")) {
          body = await res.json().catch((error) => {
            signal.throwIfAborted();
            if (error instanceof SyntaxError) return null;
            throw error;
          });
        } else {
          const text = await res.text();
          body = text || null;
        }

        signal.throwIfAborted();
        if (!res.ok) {
          const message =
            (body && typeof body === "object" && body.message) ||
            `Error HTTP ${res.status} al llamar a ${service}`;
          throw new HttpError(message, res.status, service, body, {
            durationMs: Date.now() - start,
            upstreamCode: extractUpstreamCode(service, body),
            upstreamHeaders: pickUpstreamHeaders(res.headers),
          });
        }

        if (options.fullResponse) {
          return { body, status: res.status, headers: res.headers };
        }
        return body;
      }, { signal, timeoutError });
    }, { signal });
  } catch (err) {
    const durationMs = Date.now() - start;
    if (signal.aborted) {
      if (signal.reason === timeoutError) timeoutError.durationMs = durationMs;
      throw signal.reason;
    }
    if (err.code === "GW_CIRCUIT_OPEN") {
      throw new HttpError("Servicio temporalmente bloqueado por el Circuit Breaker", 503, service, null, {
        code: err.code, durationMs, upstreamHeaders: { "Retry-After": String(err.retryAfter) },
      });
    }
    if (err.code === "GW_POOL_SATURATED" || err.code === "GW_POOL_QUEUE_TIMEOUT") {
      throw new HttpError("Capacidad temporal del Gateway agotada", 503, service, null, {
        code: err.code, durationMs,
      });
    }
    if (err.name === "AbortError") {
      throw new HttpError("Timeout de solicitud al microservicio", 408, service, null, {
        code: "TIMEOUT",
        durationMs,
      });
    }
    if (err instanceof HttpError) {
      if (err.durationMs == null) {
        err.durationMs = durationMs;
      }
      throw err;
    }
    throw new HttpError(err.message || "Error de red al llamar al microservicio", undefined, service, null, {
      code: "NETWORK_ERROR",
      durationMs,
    });
  } finally {
    clearTimeout(timeoutId);
  }
}

function get(service, path, options = {}) {
  return request(service, path, { ...options, method: "GET" });
}

function post(service, path, body, options = {}) {
  return request(service, path, { ...options, method: "POST", body });
}

function put(service, path, body, options = {}) {
  return request(service, path, { ...options, method: "PUT", body });
}

function patch(service, path, body, options = {}) {
  return request(service, path, { ...options, method: "PATCH", body });
}

function del(service, path, options = {}) {
  return request(service, path, { ...options, method: "DELETE" });
}

module.exports = {
  request,
  get,
  post,
  put,
  patch,
  delete: del,
  HttpError,
};
