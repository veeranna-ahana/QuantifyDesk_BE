function registerApplicationMetrics(context) {
  const { registry, client, labels } = context;
  const common = ["application", "environment", "instance", "version"];

  context.metrics.application_info = new client.Gauge({
    name: "application_info",
    help: "Application build information.",
    labelNames: common,
    registers: [registry],
  });
  context.metrics.application_start_time_seconds = new client.Gauge({
    name: "application_start_time_seconds",
    help: "Application monitoring initialization time as a Unix timestamp.",
    labelNames: common,
    registers: [registry],
  });
  context.metrics.application_startup_duration_seconds = new client.Gauge({
    name: "application_startup_duration_seconds",
    help: "Application startup duration from monitoring initialization until HTTP listen success.",
    labelNames: common,
    registers: [registry],
  });
  context.metrics.application_ready_status = new client.Gauge({
    name: "application_ready_status",
    help: "Application readiness after successful HTTP listen; 1 ready, 0 not ready.",
    labelNames: common,
    registers: [registry],
  });
  context.metrics.application_liveness_status = new client.Gauge({
    name: "application_liveness_status",
    help: "HTTP server liveness lifecycle status; 1 listening, 0 not listening or stopping.",
    labelNames: common,
    registers: [registry],
  });
  context.metrics.application_uptime_seconds = new client.Gauge({
    name: "application_uptime_seconds",
    help: "Node.js process uptime in seconds.",
    labelNames: common,
    registers: [registry],
  });

  context.startedAtWallMs = Date.now();
  context.startedAtMonotonic = process.hrtime.bigint();
  context.metrics.application_info.set(labels, 1);
  context.metrics.application_start_time_seconds.set(labels, context.startedAtWallMs / 1000);
  context.metrics.application_ready_status.set(labels, 0);
  context.metrics.application_liveness_status.set(labels, 0);
  context.metrics.application_uptime_seconds.set(labels, process.uptime());

  context.applicationInterval = setInterval(() => {
    context.metrics.application_uptime_seconds.set(labels, process.uptime());
  }, context.config.collectionIntervalMs);
  context.applicationInterval.unref();
}

function markReady(context) {
  const elapsed = Number(process.hrtime.bigint() - context.startedAtMonotonic) / 1e9;
  context.metrics.application_startup_duration_seconds.set(context.labels, elapsed);
  context.metrics.application_ready_status.set(context.labels, 1);
  context.metrics.application_liveness_status.set(context.labels, 1);
}

function markStopping(context) {
  context.metrics.application_ready_status.set(context.labels, 0);
  context.metrics.application_liveness_status.set(context.labels, 0);
}

module.exports = { registerApplicationMetrics, markReady, markStopping };
