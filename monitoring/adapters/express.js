const { normalizeRoute } = require("../metrics/http");

function expressMiddleware(context, options = {}) {
  const exclusions = new Set((options.exclusions || ["/metrics", "/health"]).map(String));

  return function monitoringMiddleware(req, res, next) {
    if (exclusions.has(req.path)) return next();

    const method = String(req.method).toUpperCase();
    const started = process.hrtime.bigint();
    let settled = false;

    context.metrics.http_server_requests_active.inc({ ...context.labels, method });

    function finalize(abnormal = false) {
      if (settled) return;
      settled = true;
      context.metrics.http_server_requests_active.dec({ ...context.labels, method });

      const elapsed = Number(process.hrtime.bigint() - started) / 1e9;
      const uri = normalizeRoute(req);
      let status;
      let outcome;
      let exception;

      if (abnormal) {
        status = "0";
        outcome = "abnormal_close";
        exception = "abnormal_close";
      } else {
        status = String(res.statusCode);
        if (status.startsWith("2")) outcome = "success";
        else if (status.startsWith("3")) outcome = "redirect";
        else if (status.startsWith("4")) outcome = "client_error";
        else outcome = "server_error";
        exception = status.startsWith("5") ? "server_error" : "none";
      }

      const labels = { ...context.labels, method, uri, status, outcome, exception };
      context.metrics.http_server_requests_total.inc(labels);
      context.metrics.http_server_request_duration_seconds.observe(labels, elapsed);

      if (abnormal || status.startsWith("4") || status.startsWith("5")) {
        context.metrics.http_server_request_errors_total.inc({
          ...context.labels,
          method,
          uri,
          status,
          exception,
        });
      }
    }

    res.once("finish", () => finalize(false));
    res.once("close", () => {
      if (!res.writableEnded) finalize(true);
    });
    req.once("aborted", () => finalize(true));
    next();
  };
}

module.exports = { expressMiddleware };
