const v8 = require("v8");
const asyncHooks = require("async_hooks");
const { performance, PerformanceObserver, monitorEventLoopDelay } = require("perf_hooks");

function registerRuntimeMetrics(context) {
  const { registry, client, labels } = context;
  const common = ["application", "environment", "instance", "version"];

  context.metrics.nodejs_heap_size_limit_bytes = new client.Gauge({
    name: "nodejs_heap_size_limit_bytes",
    help: "V8 heap size limit in bytes.",
    labelNames: common,
    registers: [registry],
  });
  context.metrics.nodejs_heap_spaces_used_bytes = new client.Gauge({
    name: "nodejs_heap_spaces_used_bytes",
    help: "V8 heap space used size in bytes.",
    labelNames: [...common, "space"],
    registers: [registry],
  });
  context.metrics.nodejs_heap_spaces_size_bytes = new client.Gauge({
    name: "nodejs_heap_spaces_size_bytes",
    help: "V8 heap space size in bytes.",
    labelNames: [...common, "space"],
    registers: [registry],
  });
  context.metrics.nodejs_gc_count_total = new client.Counter({
    name: "nodejs_gc_count_total",
    help: "Count of garbage collection events observed by Node.js PerformanceObserver.",
    labelNames: [...common, "gc_kind"],
    registers: [registry],
  });
  context.metrics.nodejs_gc_duration_seconds = new client.Histogram({
    name: "nodejs_gc_duration_seconds",
    help: "Garbage collection duration in seconds.",
    labelNames: [...common, "gc_kind"],
    buckets: [0.0001, 0.0005, 0.001, 0.005, 0.01, 0.05, 0.1, 0.5, 1],
    registers: [registry],
  });
  context.metrics.nodejs_event_loop_utilization_ratio = new client.Gauge({
    name: "nodejs_event_loop_utilization_ratio",
    help: "Node.js event-loop utilization ratio returned by performance.eventLoopUtilization.",
    labelNames: common,
    registers: [registry],
  });
  context.metrics.nodejs_event_loop_lag_seconds = new client.Gauge({
    name: "nodejs_event_loop_lag_seconds",
    help: "Node.js event-loop mean lag measured with perf_hooks.monitorEventLoopDelay.",
    labelNames: common,
    registers: [registry],
  });
  context.metrics.nodejs_active_resources = new client.Gauge({
    name: "nodejs_active_resources",
    help: "Active public async_hooks resources.",
    labelNames: common,
    registers: [registry],
  });
  context.metrics.nodejs_info = new client.Gauge({
    name: "nodejs_info",
    help: "Node.js runtime version information.",
    labelNames: [...common, "node_version"],
    registers: [registry],
  });
  context.metrics.v8_info = new client.Gauge({
    name: "v8_info",
    help: "V8 runtime version information.",
    labelNames: [...common, "v8_version"],
    registers: [registry],
  });

  context.metrics.nodejs_info.set({ ...labels, node_version: process.version }, 1);
  context.metrics.v8_info.set({ ...labels, v8_version: process.versions.v8 }, 1);

  let elu = typeof performance.eventLoopUtilization === "function"
    ? performance.eventLoopUtilization()
    : null;

  const lag = typeof monitorEventLoopDelay === "function"
    ? monitorEventLoopDelay({ resolution: 10 })
    : null;
  if (lag) lag.enable();
  context.eventLoopLag = lag;

  context.gcObserver = typeof PerformanceObserver === "function"
    ? new PerformanceObserver(list => {
        for (const entry of list.getEntries()) {
          const kind = gcKind(
            entry.detail && typeof entry.detail.kind === "number"
              ? entry.detail.kind
              : null
          );
          const gcLabels = { ...labels, gc_kind: kind };
          context.metrics.nodejs_gc_count_total.inc(gcLabels, 1);
          context.metrics.nodejs_gc_duration_seconds.observe(gcLabels, entry.duration / 1000);
        }
      })
    : null;
  if (context.gcObserver) context.gcObserver.observe({ entryTypes: ["gc"] });

  let activeResources = 0;
  context.asyncHook = asyncHooks.createHook({
    init() {
      activeResources += 1;
    },
    destroy() {
      activeResources = Math.max(0, activeResources - 1);
    },
  });
  context.asyncHook.enable();
  context.metrics.nodejs_active_resources.set(labels, 0);

  context.runtimeInterval = setInterval(() => {
    const heap = v8.getHeapStatistics();
    context.metrics.nodejs_heap_size_limit_bytes.set(labels, heap.heap_size_limit);

    for (const space of v8.getHeapSpaceStatistics()) {
      const spaceLabels = { ...labels, space: space.space_name };
      context.metrics.nodejs_heap_spaces_used_bytes.set(spaceLabels, space.space_used_size);
      context.metrics.nodejs_heap_spaces_size_bytes.set(spaceLabels, space.space_size);
    }

    if (elu && typeof performance.eventLoopUtilization === "function") {
      const next = performance.eventLoopUtilization(elu);
      elu = performance.eventLoopUtilization();
      context.metrics.nodejs_event_loop_utilization_ratio.set(labels, next.utilization || 0);
    }
    if (lag) {
      context.metrics.nodejs_event_loop_lag_seconds.set(labels, Number(lag.mean) / 1e9);
      lag.reset();
    }
    context.metrics.nodejs_active_resources.set(labels, activeResources);
  }, context.config.collectionIntervalMs);
  context.runtimeInterval.unref();
}

function gcKind(kind) {
  if (kind === 1) return "minor";
  if (kind === 2) return "major";
  if (kind === 4) return "incremental";
  if (kind === 8) return "weakcb";
  return "unknown";
}

module.exports = { registerRuntimeMetrics, gcKind };
