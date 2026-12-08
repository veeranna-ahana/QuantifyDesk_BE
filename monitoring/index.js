const { resolveConfig } = require("./config");
const { createRegistry, client } = require("./registry");
const { registerApplicationMetrics, markReady, markStopping } = require("./metrics/application");
const { registerHttpMetrics } = require("./metrics/http");
const { registerProcessMetrics } = require("./metrics/process");
const { registerSystemMetrics } = require("./metrics/system");
const { registerDiskMetrics } = require("./metrics/disk");
const { registerContainerMetrics } = require("./metrics/container");
const { registerRuntimeMetrics } = require("./metrics/runtime");
const { registerDatabaseMetrics } = require("./metrics/database");
const { registerLoggingMetrics } = require("./metrics/logging");
const { registerSecurityMetrics } = require("./metrics/security");
const { expressMiddleware } = require("./adapters/express");
const { instrumentMysqlPool } = require("./adapters/mysql");
const { attachWinston } = require("./adapters/winston");

let singleton = null;

function initialize(options = {}) {
  if (singleton) return singleton;
  const config = resolveConfig(options);
  const registry = createRegistry();
  const context = {
    config,
    labels: config.labels,
    registry,
    client,
    metrics: {},
    containerCpuLimitCores: null,
  };

  if (config.enabled) {
    if (config.collectors.application) registerApplicationMetrics(context);
    if (config.collectors.http) registerHttpMetrics(context);
    if (config.collectors.process) registerProcessMetrics(context);
    if (config.collectors.system) registerSystemMetrics(context);
    if (config.collectors.disk) registerDiskMetrics(context);
    if (config.collectors.container) registerContainerMetrics(context);
    if (config.collectors.runtime) registerRuntimeMetrics(context);
    if (config.collectors.database) registerDatabaseMetrics(context);
    if (config.collectors.logging) registerLoggingMetrics(context);
    if (config.collectors.security) registerSecurityMetrics(context);
  }

  const monitor = {
    context,
    registry,
    config,
    http: {
      middleware: middlewareOptions =>
        expressMiddleware(context, middlewareOptions),
    },
    metrics: {
      path: config.metricsPath,
      handler: () => async function metricsHandler(req, res) {
        res.set(
          "Content-Type",
          registry.contentType || "text/plain; version=0.0.4; charset=utf-8"
        );
        res.status(200).send(await registry.metrics());
      },
    },
    mysql: (pool, databaseOptions = {}) =>
      config.enabled && context.metrics.database_connections_active
        ? instrumentMysqlPool(context, pool, databaseOptions)
        : undefined,
    winston: logger =>
      config.enabled && context.metrics.application_log_events_total
        ? attachWinston(context, logger)
        : undefined,
    markReady: () =>
      config.collectors.application ? markReady(context) : undefined,
    markStopping: () =>
      config.collectors.application ? markStopping(context) : undefined,
    security: {
      observeStart(req) {
        if (!context.metrics.authentication_attempts_total) return null;
        return {
          started: process.hrtime.bigint(),
        };
      },
      observeAttempt(observation, outcome) {
        if (!observation) return;
        const elapsed = Number(process.hrtime.bigint() - observation.started) / 1e9;
        context.metrics.authentication_attempts_total.inc({
          ...context.labels,
          outcome,
        });
        context.metrics.security_middleware_duration_seconds.observe(
          { ...context.labels, outcome },
          elapsed
        );
      },
      observeSuccess() {
        if (context.metrics.authentication_successes_total) {
          context.metrics.authentication_successes_total.inc(context.labels);
        }
      },
      observeFailure(reason) {
        if (context.metrics.authentication_failures_total) {
          context.metrics.authentication_failures_total.inc({
            ...context.labels,
            reason,
          });
        }
      },
      observeAccessDenied(reason) {
        if (context.metrics.access_denied_total) {
          context.metrics.access_denied_total.inc({
            ...context.labels,
            reason,
          });
        }
      },
    },
    shutdown: () => {
      for (const key of [
        "applicationInterval",
        "processInterval",
        "systemInterval",
        "diskInterval",
        "containerInterval",
        "runtimeInterval",
        "eventLoopLag",
        "gcObserver",
        "asyncHook",
      ]) {
        const value = context[key];
        if (value && typeof value.unref === "function") value.unref();
        if (value && typeof value.disconnect === "function") value.disconnect();
        if (value && typeof value.disable === "function") value.disable();
        if (value && typeof value.close === "function") value.close();
        if (typeof value === "object" && key.endsWith("Interval")) clearInterval(value);
      }
    },
  };

  singleton = monitor;
  return monitor;
}

function resetForTests() {
  if (singleton) singleton.shutdown();
  singleton = null;
}

function getMonitor() {
  return singleton;
}

module.exports = { initialize, getMonitor, resetForTests };
