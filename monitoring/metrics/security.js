function registerSecurityMetrics(context) {
  const { registry, client } = context;
  const common = ["application", "environment", "instance", "version"];

  context.metrics.authentication_attempts_total = new client.Counter({
    name: "authentication_attempts_total",
    help: "Total authentication attempts handled by the application middleware.",
    labelNames: [...common, "outcome"],
    registers: [registry],
  });
  context.metrics.authentication_successes_total = new client.Counter({
    name: "authentication_successes_total",
    help: "Total successful authentication validations.",
    labelNames: common,
    registers: [registry],
  });
  context.metrics.authentication_failures_total = new client.Counter({
    name: "authentication_failures_total",
    help: "Total authentication failures.",
    labelNames: [...common, "reason"],
    registers: [registry],
  });
  context.metrics.access_denied_total = new client.Counter({
    name: "access_denied_total",
    help: "Total authentication access-denied responses.",
    labelNames: [...common, "reason"],
    registers: [registry],
  });
  context.metrics.security_middleware_duration_seconds = new client.Histogram({
    name: "security_middleware_duration_seconds",
    help: "Authentication middleware duration in seconds.",
    labelNames: [...common, "outcome"],
    buckets: [0.001, 0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10],
    registers: [registry],
  });
}

module.exports = { registerSecurityMetrics };
