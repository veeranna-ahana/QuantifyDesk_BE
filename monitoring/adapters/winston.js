const Transport = require("winston-transport");

class MonitoringTransport extends Transport {
  constructor(context) {
    super({ level: "silly" });
    this.context = context;
  }

  log(info, callback) {
    setImmediate(() => callback(null, true));
    const level = normalizeLevel(info && info.level);
    this.context.metrics.application_log_events_total.inc({
      level,
      ...this.context.labels,
    });
  }
}

function normalizeLevel(level) {
  const value = String(level || "").toLowerCase();
  return ["trace", "debug", "info", "warn", "error", "fatal"].includes(value)
    ? value
    : "other";
}

function attachWinston(context, logger) {
  if (!logger || typeof logger.add !== "function") return;
  if (logger.__a2iMonitoringTransport) return;

  const transport = new MonitoringTransport(context);
  transport.__monitoringTransport = true;
  logger.add(transport);
  logger.__a2iMonitoringTransport = transport;
  return transport;
}

module.exports = { attachWinston, MonitoringTransport, normalizeLevel };
