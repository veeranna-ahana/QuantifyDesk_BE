const fs = require("fs");
const path = require("path");

function registerDiskMetrics(context) {
  const { registry, client, labels } = context;
  const common = ["application", "environment", "instance", "version"];
  const definitions = {
    disk_total_bytes: "Total bytes on the filesystem containing the application working directory.",
    disk_free_bytes: "Free bytes on the filesystem containing the application working directory.",
    disk_used_bytes: "Used bytes on the filesystem containing the application working directory.",
    disk_usage_ratio: "Disk usage ratio for the application working-directory filesystem.",
  };
  for (const [name, help] of Object.entries(definitions)) {
    context.metrics[name] = new client.Gauge({
      name,
      help,
      labelNames: common,
      registers: [registry],
    });
  }

  context.diskInterval = setInterval(() => {
    try {
      const root = path.parse(process.cwd()).root || process.cwd();
      const stat = fs.statfsSync(root);
      const total = Number(stat.blocks) * Number(stat.bsize);
      const free = Number(stat.bfree) * Number(stat.bsize);
      const used = Math.max(0, total - free);
      context.metrics.disk_total_bytes.set(labels, total);
      context.metrics.disk_free_bytes.set(labels, free);
      context.metrics.disk_used_bytes.set(labels, used);
      context.metrics.disk_usage_ratio.set(labels, total > 0 ? used / total : 0);
    } catch (_) {
      // Unsupported or inaccessible filesystem metrics are omitted.
    }
  }, context.config.collectionIntervalMs);
  context.diskInterval.unref();
}

module.exports = { registerDiskMetrics };
