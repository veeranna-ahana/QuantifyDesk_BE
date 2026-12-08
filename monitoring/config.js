const os = require("os");

function toBoolean(value, fallback) {
  if (value === undefined || value === null || value === "") return fallback;
  return !["false", "0", "off", "no"].includes(String(value).toLowerCase());
}

function resolveConfig(options = {}) {
  return {
    labels: {
      application: String(options.application || process.env.APP_NAME || "unknown"),
      environment: String(options.environment || process.env.APP_ENV || "unknown"),
      instance: String(options.instance || process.env.APP_INSTANCE || os.hostname()),
      version: String(options.version || process.env.APP_VERSION || "unknown"),
    },
    metricsPath: String(options.metricsPath || process.env.METRICS_PATH || "/metrics"),
    enabled: options.enabled === undefined
      ? toBoolean(process.env.METRICS_ENABLED, true)
      : toBoolean(options.enabled, true),
    collectionIntervalMs: Math.max(
      1000,
      Number(options.collectionIntervalMs || process.env.METRICS_COLLECTION_INTERVAL_MS || 15000)
    ),
    collectors: {
      application: toBoolean(options.collectors?.application, true),
      http: toBoolean(options.collectors?.http, true),
      process: toBoolean(options.collectors?.process, true),
      system: toBoolean(options.collectors?.system, true),
      disk: toBoolean(options.collectors?.disk, true),
      container: toBoolean(options.collectors?.container, true),
      runtime: toBoolean(options.collectors?.runtime, true),
      database: toBoolean(options.collectors?.database, true),
      logging: toBoolean(options.collectors?.logging, true),
      security: toBoolean(options.collectors?.security, true),
    },
  };
}

module.exports = { resolveConfig, toBoolean };
