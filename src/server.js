require("dotenv").config({
  path: require("path").join(__dirname, "..", ".env"),
});
const app = require("./app");
const tracing = require("../monitoring/tracing/tracing");
tracing.initialize();

// ─── Start scheduled jobs ───
const { startHrmsSyncJob } = require("../services/hrmsSyncJob");
startHrmsSyncJob();

const PORT = process.env.PORT || 5000;

// #AMS STARTED
const monitoring = require("../monitoring");
const { infoLogger, logAmsError } = require("../middleware/logger");
const monitor = monitoring.getMonitor();
const server = app.listen(PORT, () => {
  app.locals.amsReady = true;
  if (monitor.config.enabled) monitor.markReady();
  infoLogger.info({
    event: "application_started",
    port: server.address().port,
  });
});

server.on("error", (error) => {
  app.locals.amsReady = false;
  if (monitor.config.enabled) monitor.markStopping();
  logAmsError(error, {
    event: "application_startup_error",
    port: PORT,
  });
  monitor.shutdown();
  process.exit(1);
});

let shuttingDown = false;
function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  app.locals.amsReady = false;
  if (monitor.config.enabled) monitor.markStopping();
  infoLogger.info({
    event: "application_stopping",
    signal,
  });

  const shutdownTimeout = setTimeout(() => {
    monitor.shutdown();
    process.exit(1);
  }, 10000);
  shutdownTimeout.unref();

  server.close((error) => {
    clearTimeout(shutdownTimeout);
    monitor.shutdown();
    if (error) {
      logAmsError(error, {
        event: "application_shutdown_error",
        signal,
      });
      process.exit(1);
      return;
    }
    infoLogger.info({
      event: "application_stopped",
      signal,
    });
    process.exit(0);
  });
}

process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));
// #AMS ENDED
