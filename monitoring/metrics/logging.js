function registerLoggingMetrics(context) {
  const { registry, client } = context;
  context.metrics.application_log_events_total = new client.Counter({
    name: "application_log_events_total",
    help: "Total eligible Winston log events emitted to the monitoring transport.",
    labelNames: ["level", "application", "environment", "instance", "version"],
    registers: [registry],
  });
}

module.exports = { registerLoggingMetrics };
