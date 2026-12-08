const winston = require("winston");
const { format } = require("winston");
const moment = require("moment-timezone");
const DailyRotateFile = require("winston-daily-rotate-file");
const path = require("path");

// Define a custom timestamp format function for IST
const customTimestamp = format((info) => {
  info.timestamp = moment().tz("Asia/Kolkata").format();
  return info;
});

// Logger files path config
const logDir = path.join(__dirname, "../loggers");

// Create an info logger with daily rotation
const infoLogger = winston.createLogger({
  transports: [
    new DailyRotateFile({
      filename: path.join(logDir, "info-%DATE%.log"),
      datePattern: "YYYY-MM-DD",
      level: "info",
      format: format.combine(
        format.timestamp(),
        customTimestamp(),
        format.json(),
        format.prettyPrint()
      ),
    }),
  ],
});

// Create an error logger with daily rotation
const errorLogger = winston.createLogger({
  transports: [
    new DailyRotateFile({
      filename: path.join(logDir, "error-%DATE%.log"),
      datePattern: "YYYY-MM-DD",
      level: "error",
      format: format.combine(
        format.timestamp(),
        customTimestamp(),
        format.json(),
        format.prettyPrint()
      ),
    }),
  ],
});

// Log info level messages
function infoLog(endpoint, res) {
  return infoLogger.info(`Successful response from ${endpoint}`);
}

// Log error level messages
function errorLog(endpoint, error) {
  return errorLogger.error(
    `Failure in ${endpoint} : ${error.message || error}`,
  );
}

// #AMS STARTED
function redactAmsText(value) {
  return String(value === undefined || value === null ? "" : value)
    .replace(/\bBearer\s+[A-Za-z0-9._~+/-]+=*/gi, "Bearer [REDACTED]")
    .replace(
      /\b(password|passwd|secret|token|authorization|api[_-]?key)(\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s,;]+)/gi,
      "$1$2[REDACTED]",
    )
    .replace(/(https?:\/\/)[^/@\s:]+:[^/@\s]+@/gi, "$1[REDACTED]@");
}

function logAmsRequest(entry) {
  const safeEntry = {
    event: "http_request",
    request_id: entry.request_id,
    method: entry.method,
    route: entry.route,
    status_code: entry.status_code,
    duration_ms: entry.duration_ms,
    outcome: entry.outcome,
  };

  if (entry.status_code >= 500) return errorLogger.error(safeEntry);
  if (entry.status_code >= 400) return infoLogger.warn(safeEntry);
  return infoLogger.info(safeEntry);
}

function logAmsError(error, metadata = {}) {
  const exception =
    error && typeof error === "object" ? error : { message: String(error) };
  const safeMetadata = {};
  for (const key of ["request_id", "method", "route", "status_code", "signal", "port"]) {
    if (metadata[key] !== undefined) safeMetadata[key] = metadata[key];
  }

  const stack = exception.stack
    ? redactAmsText(exception.stack)
    : undefined;
  errorLogger.error({
    ...safeMetadata,
    event: metadata.event || "http_exception",
    exception: {
      name: redactAmsText(exception.name || "Error"),
      message: redactAmsText(exception.message || String(error)),
      ...(stack ? { stack } : {}),
    },
  });
}
// #AMS ENDED

module.exports = {
  infoLog,
  errorLog,
  // #AMS STARTED
  infoLogger,
  errorLogger,
  logAmsRequest,
  logAmsError,
  redactAmsText,
  // #AMS ENDED
};
