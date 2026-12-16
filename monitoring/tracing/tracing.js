
const os = require("os");

let api = null;
let sdk = null;
let initialized = false;

function isEnabled(value) {
  if (value === undefined || value === null || value === "") {
    return true;
  }

  return ["true", "1", "yes", "on"].includes(
    String(value).toLowerCase()
  );
}

function getExporterEndpoint() {
  const endpoint =
    process.env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT ||
    (process.env.OTEL_EXPORTER_OTLP_ENDPOINT
      ? `${process.env.OTEL_EXPORTER_OTLP_ENDPOINT.replace(/\/+$/, "")}/v1/traces`
      : "http://tempo:4318/v1/traces");

  let parsed;

  try {
    parsed = new URL(endpoint);
  } catch (error) {
    throw new Error(
      "OTLP trace exporter endpoint must be a valid URL",
      { cause: error }
    );
  }

  if (!["http:", "https:"].includes(parsed.protocol)) {
    throw new Error(
      "OTLP trace exporter endpoint must use HTTP or HTTPS"
    );
  }

  return parsed.toString();
}

function normalizePath(path) {
  return String(path || "/").split(/[?#]/, 1)[0] || "/";
}

function initialize() {
  if (initialized) return;

  if (!isEnabled(process.env.TRACING_ENABLED)) {
    initialized = true;
    console.log("[OpenTelemetry] Tracing is disabled");
    return;
  }

  const { trace } = require("@opentelemetry/api");

  const {
    OTLPTraceExporter,
  } = require("@opentelemetry/exporter-trace-otlp-http");

  const {
    getNodeAutoInstrumentations,
  } = require("@opentelemetry/auto-instrumentations-node");

  const {
    Resource,
  } = require("@opentelemetry/resources");

  const {
    NodeSDK,
  } = require("@opentelemetry/sdk-node");

  const {
    ParentBasedSampler,
    TraceIdRatioBasedSampler,
  } = require("@opentelemetry/sdk-trace-base");

  // Validate sampling ratio
  const sampleRatio = Number(
    process.env.TRACING_SAMPLE_RATIO || 1
  );

  if (
    !Number.isFinite(sampleRatio) ||
    sampleRatio < 0 ||
    sampleRatio > 1
  ) {
    throw new Error(
      "TRACING_SAMPLE_RATIO must be a number from 0 to 1"
    );
  }

  // Ignore health and metrics endpoints
  const excludedPaths = new Set([
    process.env.METRICS_PATH || "/metrics",
    "/api/health",
    "/health",
    "/ready",
  ]);

  // Service information
  const serviceName =
    process.env.OTEL_SERVICE_NAME ||
    process.env.APP_NAME ||
    "ahana-autopilot-backend";

  // Create resource using OpenTelemetry 1.30.1 API
  const resource = Resource.default().merge(
    new Resource({
      "service.name": serviceName,
      "service.version": process.env.APP_VERSION || "unknown",
      "service.instance.id":
        process.env.APP_INSTANCE || os.hostname(),
      "deployment.environment.name":
        process.env.APP_ENV ||
        process.env.NODE_ENV ||
        "unknown",
    })
  );

  // Configure OTLP exporter
  const traceExporter = new OTLPTraceExporter({
    url: getExporterEndpoint(),
  });

  // Initialize Node SDK
  sdk = new NodeSDK({
    resource,

    sampler: new ParentBasedSampler({
      root: new TraceIdRatioBasedSampler(sampleRatio),
    }),

    traceExporter,

    instrumentations: [
      getNodeAutoInstrumentations({
        "@opentelemetry/instrumentation-express": {
          enabled: true,
        },

        "@opentelemetry/instrumentation-http": {
          enabled: true,

          ignoreIncomingRequestHook(request) {
            return excludedPaths.has(
              normalizePath(request.url)
            );
          },

          requestHook(span, request) {
            const path = normalizePath(request.url);

            span.setAttribute("url.full", path);
            span.setAttribute("url.path", path);
            span.setAttribute("url.query", "");
            span.setAttribute("http.target", path);
          },
        },

        "@opentelemetry/instrumentation-mysql2": {
          enabled: true,
        },
      }),
    ],
  });

  sdk.start();

  api = { trace };
  initialized = true;

  console.log(
    `[OpenTelemetry] Tracing initialized successfully for ${serviceName}`
  );

  console.log(
    `[OpenTelemetry] Exporter endpoint: ${getExporterEndpoint()}`
  );
}

// Get currently active trace and span IDs
function getActiveSpanContext() {
  const activeSpan = api && api.trace.getActiveSpan();

  const spanContext = activeSpan
    ? activeSpan.spanContext()
    : null;

  if (
    !spanContext ||
    !spanContext.traceId ||
    !spanContext.spanId
  ) {
    return null;
  }

  return {
    traceId: spanContext.traceId,
    spanId: spanContext.spanId,
  };
}

// Gracefully shut down OpenTelemetry
async function shutdown() {
  if (!sdk) return;

  const activeSdk = sdk;

  sdk = null;
  initialized = false;
  api = null;

  try {
    await activeSdk.shutdown();
    console.log("[OpenTelemetry] SDK shutdown completed");
  } catch (error) {
    console.error(
      "[OpenTelemetry] SDK shutdown failed:",
      error
    );

    throw error;
  }
}

module.exports = {
  initialize,
  getActiveSpanContext,
  shutdown,
};
