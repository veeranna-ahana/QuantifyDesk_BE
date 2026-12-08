function registerDatabaseMetrics(context) {
  const { registry, client } = context;
  const common = ["application", "environment", "instance", "version"];
  const databaseLabels = [...common, "db_type", "db_host", "db_name"];

  context.metrics.database_connections_active = new client.Gauge({
    name: "database_connections_active",
    help: "Database connections acquired and not yet released.",
    labelNames: databaseLabels,
    registers: [registry],
  });
  context.metrics.database_connections_waiting = new client.Gauge({
    name: "database_connections_waiting",
    help: "Database connection acquisition callbacks waiting in a public pool queue.",
    labelNames: databaseLabels,
    registers: [registry],
  });
  context.metrics.database_connections_max = new client.Gauge({
    name: "database_connections_max",
    help: "Configured maximum database connections.",
    labelNames: databaseLabels,
    registers: [registry],
  });
  context.metrics.database_operations_total = new client.Counter({
    name: "database_operations_total",
    help: "Total successfully completed or failed database operations.",
    labelNames: [...databaseLabels, "operation", "status"],
    registers: [registry],
  });
  context.metrics.database_operation_duration_seconds = new client.Histogram({
    name: "database_operation_duration_seconds",
    help: "Database operation duration in seconds.",
    labelNames: [...databaseLabels, "operation", "status"],
    buckets: [0.001, 0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10],
    registers: [registry],
  });
  context.metrics.database_errors_total = new client.Counter({
    name: "database_errors_total",
    help: "Total database operation errors.",
    labelNames: [...databaseLabels, "operation"],
    registers: [registry],
  });
}

module.exports = { registerDatabaseMetrics };
