const os = require("os");
const fs = require("fs");

function registerProcessMetrics(context) {
  const { registry, client, labels } = context;
  const common = ["application", "environment", "instance", "version"];

  const gauges = [
    ["process_cpu_usage_cores", "Process CPU utilization expressed in average CPU cores used."],
    ["process_cpu_usage_ratio", "Process CPU utilization normalized to available CPU capacity."],
    ["process_memory_usage_bytes", "Process resident set size in bytes."],
    ["process_heap_used_bytes", "V8 heap used by this process in bytes."],
    ["process_heap_total_bytes", "V8 heap allocated to this process in bytes."],
    ["process_external_memory_bytes", "Process external memory in bytes."],
    ["process_array_buffer_memory_bytes", "Process ArrayBuffer backing-store memory in bytes."],
    ["process_uptime_seconds", "Node.js process uptime in seconds."],
    ["process_start_time_seconds", "Node.js process start time as a Unix timestamp."],
  ];
  for (const [name, help] of gauges) {
    context.metrics[name] = new client.Gauge({
      name,
      help,
      labelNames: common,
      registers: [registry],
    });
  }
  context.metrics.process_cpu_usage_seconds_total = new client.Counter({
    name: "process_cpu_usage_seconds_total",
    help: "Cumulative process CPU time in seconds.",
    labelNames: common,
    registers: [registry],
  });

  context.metrics.process_start_time_seconds.set(labels, Date.now() / 1000 - process.uptime());

  if (process.platform !== "win32" && fs.existsSync("/proc/self/fd")) {
    context.metrics.process_open_file_descriptors = new client.Gauge({
      name: "process_open_file_descriptors",
      help: "Open file descriptor count for this process.",
      labelNames: common,
      registers: [registry],
    });
  }
  if (process.platform !== "win32" && fs.existsSync("/proc/self/limits")) {
    context.metrics.process_max_file_descriptors = new client.Gauge({
      name: "process_max_file_descriptors",
      help: "Maximum file descriptor count allowed for this process.",
      labelNames: common,
      registers: [registry],
    });
  }

  let previousCpu = process.cpuUsage();
  let previousWall = process.hrtime.bigint();
  context.processInterval = setInterval(() => {
    const wallNow = process.hrtime.bigint();
    const cpuNow = process.cpuUsage(previousCpu);
    const elapsedMicros = Number(wallNow - previousWall) / 1000;
    const cpuMicros = cpuNow.user + cpuNow.system;
    const cores = elapsedMicros > 0 ? cpuMicros / elapsedMicros : 0;

    context.metrics.process_cpu_usage_seconds_total.inc(labels, cpuMicros / 1e6);
    context.metrics.process_cpu_usage_cores.set(labels, cores);

    let capacity = null;
    if (context.containerCpuLimitCores !== null) capacity = context.containerCpuLimitCores;
    else if (typeof os.availableParallelism === "function") capacity = os.availableParallelism();
    else capacity = os.cpus().length;
    if (capacity > 0) context.metrics.process_cpu_usage_ratio.set(labels, cores / capacity);

    const memory = process.memoryUsage();
    context.metrics.process_memory_usage_bytes.set(labels, memory.rss);
    context.metrics.process_heap_used_bytes.set(labels, memory.heapUsed);
    context.metrics.process_heap_total_bytes.set(labels, memory.heapTotal);
    context.metrics.process_external_memory_bytes.set(labels, memory.external);
    context.metrics.process_array_buffer_memory_bytes.set(labels, memory.arrayBuffers || 0);
    context.metrics.process_uptime_seconds.set(labels, process.uptime());

    if (context.metrics.process_open_file_descriptors) {
      fs.readdir("/proc/self/fd", (error, files) => {
        if (!error) context.metrics.process_open_file_descriptors.set(labels, files.length);
      });
    }
    if (context.metrics.process_max_file_descriptors) {
      fs.readFile("/proc/self/limits", "utf8", (error, data) => {
        if (error) return;
        const match = data.match(/Max open files\s+(\d+)/);
        if (match) context.metrics.process_max_file_descriptors.set(labels, Number(match[1]));
      });
    }

    previousCpu = process.cpuUsage();
    previousWall = wallNow;
  }, context.config.collectionIntervalMs);
  context.processInterval.unref();
}

module.exports = { registerProcessMetrics };
