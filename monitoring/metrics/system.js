const os = require("os");

function registerSystemMetrics(context) {
  const { registry, client, labels } = context;
  const common = ["application", "environment", "instance", "version"];
  const definitions = {
    system_cpu_usage_ratio: "Host or VM CPU usage ratio.",
    system_cpu_cores: "Host or VM available logical CPU count.",
    system_load_average_1m: "Host or VM one-minute system load average.",
    system_memory_total_bytes: "Host or VM total memory in bytes.",
    system_memory_used_bytes: "Host or VM memory used; total minus OS-reported free memory.",
    system_memory_available_bytes: "Host or VM OS-reported available memory in bytes.",
  };
  for (const [name, help] of Object.entries(definitions)) {
    context.metrics[name] = new client.Gauge({
      name,
      help,
      labelNames: common,
      registers: [registry],
    });
  }

  let previous = os.cpus().map(cpu => ({ ...cpu.times }));
  context.systemInterval = setInterval(() => {
    const cpus = os.cpus();
    let idle = 0;
    let total = 0;
    cpus.forEach((cpu, index) => {
      const before = previous[index] || cpu.times;
      const idleDelta = cpu.times.idle - before.idle;
      const totalDelta = Object.keys(cpu.times).reduce(
        (sum, key) => sum + (cpu.times[key] - before[key]),
        0
      );
      idle += idleDelta;
      total += totalDelta;
    });
    previous = cpus.map(cpu => ({ ...cpu.times }));

    context.metrics.system_cpu_usage_ratio.set(
      labels,
      total > 0 ? Math.max(0, Math.min(1, 1 - idle / total)) : 0
    );
    context.metrics.system_cpu_cores.set(
      labels,
      typeof os.availableParallelism === "function" ? os.availableParallelism() : cpus.length
    );
    context.metrics.system_load_average_1m.set(labels, os.loadavg()[0] || 0);

    const totalMemory = os.totalmem();
    const freeMemory = os.freemem();
    context.metrics.system_memory_total_bytes.set(labels, totalMemory);
    context.metrics.system_memory_used_bytes.set(labels, Math.max(0, totalMemory - freeMemory));
    context.metrics.system_memory_available_bytes.set(labels, freeMemory);
  }, context.config.collectionIntervalMs);
  context.systemInterval.unref();
}

module.exports = { registerSystemMetrics };
