function registerHttpMetrics(context) {
  const { registry, client } = context;
  const common = ["application", "environment", "instance", "version"];

  context.metrics.http_server_requests_total = new client.Counter({
    name: "http_server_requests_total",
    help: "Total completed or abnormal incoming HTTP requests.",
    labelNames: [...common, "method", "uri", "status", "outcome", "exception"],
    registers: [registry],
  });
  context.metrics.http_server_request_duration_seconds = new client.Histogram({
    name: "http_server_request_duration_seconds",
    help: "Incoming HTTP request duration in seconds.",
    labelNames: [...common, "method", "uri", "status", "outcome", "exception"],
    buckets: [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10],
    registers: [registry],
  });
  context.metrics.http_server_requests_active = new client.Gauge({
    name: "http_server_requests_active",
    help: "Current active incoming HTTP requests.",
    labelNames: [...common, "method"],
    registers: [registry],
  });
  context.metrics.http_server_request_errors_total = new client.Counter({
    name: "http_server_request_errors_total",
    help: "Total HTTP 4xx, 5xx or abnormal-close requests.",
    labelNames: [...common, "method", "uri", "status", "exception"],
    registers: [registry],
  });
}

function normalizeRoute(req) {
  if (req.route && typeof req.route.path === "string") {
    return req.baseUrl ? `${req.baseUrl}${req.route.path}` : req.route.path;
  }
  return "unmatched";
}

module.exports = { registerHttpMetrics, normalizeRoute };
