// #AMS STARTED
const { randomUUID } = require("crypto");
const monitoring = require("../../monitoring");
const { logAmsRequest } = require("../../middleware/logger");

function normalizedRoute(req) {
  if (req.route && typeof req.route.path === "string") {
    return req.baseUrl ? `${req.baseUrl}${req.route.path}` : req.route.path;
  }
  return req.baseUrl || "unmatched";
}

function requestLogger(req, res, next) {
  const monitor = monitoring.getMonitor();
  const incomingId = req.get("x-request-id");
  req.id =
    incomingId && /^[A-Za-z0-9._-]{1,128}$/.test(incomingId)
      ? incomingId
      : randomUUID();
  res.setHeader("X-Request-ID", req.id);

  const excludedPaths = new Set([
    monitor ? monitor.metrics.path : "/metrics",
    "/api/health",
    "/ready",
  ]);
  const excluded = excludedPaths.has(req.path);
  const started = process.hrtime.bigint();
  let settled = false;

  function finalize(abnormal = false) {
    if (settled) return;
    settled = true;

    const status = abnormal ? 0 : res.statusCode;
    if (status === 403 && monitor) {
      monitor.security.observeAccessDenied("http_403");
    }
    if (excluded) return;

    const elapsed = Number(process.hrtime.bigint() - started) / 1e6;
    const outcome = abnormal
      ? "abnormal_close"
      : status >= 500
        ? "server_error"
        : status >= 400
          ? "client_error"
          : status >= 300
            ? "redirect"
            : "success";

    logAmsRequest({
      request_id: req.id,
      method: String(req.method).toUpperCase(),
      route: normalizedRoute(req),
      status_code: status,
      duration_ms: Number(elapsed.toFixed(2)),
      outcome,
    });
  }

  res.once("finish", () => finalize());
  res.once("close", () => {
    if (!res.writableEnded) finalize(true);
  });
  req.once("aborted", () => finalize(true));
  next();
}

module.exports = requestLogger;
// #AMS ENDED
