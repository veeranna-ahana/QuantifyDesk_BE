const fs = require("fs");

function readText(file) {
  try {
    return fs.readFileSync(file, "utf8").trim();
  } catch (_) {
    return null;
  }
}

function finiteNumber(value) {
  if (value === null || value === "" || value === "max" || value === "-1") return null;
  const number = Number(value);
  return Number.isFinite(number) && number >= 0 ? number : null;
}

function parseCgroupV2() {
  const cgroup = readText("/proc/self/cgroup");
  if (!cgroup || cgroup.includes("0::/")) {
    const cpuMax = readText("/sys/fs/cgroup/cpu.max");
    const memoryMax = readText("/sys/fs/cgroup/memory.max");
    const memoryCurrent = readText("/sys/fs/cgroup/memory.current");
    return resolveV2(cpuMax, memoryMax, memoryCurrent);
  }
  return null;
}

function resolveV2(cpuMax, memoryMax, memoryCurrent) {
  let cpuLimit = null;
  if (cpuMax) {
    const parts = cpuMax.split(/\s+/);
    const quota = parts[0];
    const period = finiteNumber(parts[1]);
    const quotaNumber = finiteNumber(quota);
    if (quotaNumber !== null && period !== null && period > 0) {
      cpuLimit = quotaNumber / period;
    }
  }

  const memoryLimit = finiteNumber(memoryMax);
  const memoryUsage = finiteNumber(memoryCurrent);
  return { cpuLimit, memoryLimit, memoryUsage };
}

function parseCgroupV1() {
  const cgroup = readText("/proc/self/cgroup");
  const mountInfo = readText("/proc/self/mountinfo");
  if (!cgroup || !mountInfo) return null;

  let cpuMount = null;
  let memoryMount = null;
  let cpuCgroupPath = "";
  let memoryCgroupPath = "";

  for (const line of cgroup.split(/\r?\n/)) {
    const match = line.match(/^(\d+):([^:]*):(.+)$/);
    if (!match) continue;
    if (match[2].split(",").includes("cpu")) cpuCgroupPath = match[3];
    if (match[2].split(",").includes("memory")) memoryCgroupPath = match[3];
  }

  for (const line of mountInfo.split(/\r?\n/)) {
    const fields = line.split(/\s+/);
    const separator = fields.indexOf("-");
    if (separator < 0) continue;
    const mountPoint = fields[4];
    const superOptions = fields.slice(separator + 3).join(",");
    const optionalFields = fields.slice(5, separator).join(",");
    const mountText = `${superOptions},${optionalFields}`;
    if (!cpuMount && mountText.includes("cpu")) cpuMount = mountPoint;
    if (!memoryMount && mountText.includes("memory")) memoryMount = mountPoint;
  }

  const cpuPeriod = finiteNumber(readText(`${cpuMount || ""}/cpu.cfs_period_us`));
  const cpuQuota = finiteNumber(readText(`${cpuMount || ""}/cpu.cfs_quota_us`));
  const cpuLimit = cpuQuota !== null && cpuPeriod > 0 ? cpuQuota / cpuPeriod : null;

  const memoryLimit = finiteNumber(readText(`${memoryMount || ""}/memory.limit_in_bytes`));
  const memoryUsage = finiteNumber(readText(`${memoryMount || ""}/memory.usage_in_bytes`));
  return { cpuLimit, memoryLimit, memoryUsage };
}

function detectContainerResources() {
  if (process.platform !== "linux") return null;
  const v2 = parseCgroupV2();
  if (v2) return v2;
  return parseCgroupV1();
}

function registerContainerMetrics(context) {
  const { registry, client, labels } = context;
  const common = ["application", "environment", "instance", "version"];
  const resources = detectContainerResources();
  if (!resources) return;

  context.containerCpuLimitCores = resources.cpuLimit;

  if (resources.cpuLimit !== null) {
    context.metrics.container_cpu_limit_cores = new client.Gauge({
      name: "container_cpu_limit_cores",
      help: "Container CPU limit in cores.",
      labelNames: common,
      registers: [registry],
    });
  }
  if (resources.memoryLimit !== null) {
    context.metrics.container_memory_limit_bytes = new client.Gauge({
      name: "container_memory_limit_bytes",
      help: "Container memory limit in bytes.",
      labelNames: common,
      registers: [registry],
    });
  }
  if (resources.memoryUsage !== null) {
    context.metrics.container_memory_usage_bytes = new client.Gauge({
      name: "container_memory_usage_bytes",
      help: "Container memory usage in bytes.",
      labelNames: common,
      registers: [registry],
    });
  }

  context.containerInterval = setInterval(() => {
    const current = detectContainerResources();
    if (!current) return;
    context.containerCpuLimitCores = current.cpuLimit;

    if (current.cpuLimit !== null && context.metrics.container_cpu_limit_cores) {
      context.metrics.container_cpu_limit_cores.set(labels, current.cpuLimit);
    }
    if (current.memoryLimit !== null && context.metrics.container_memory_limit_bytes) {
      context.metrics.container_memory_limit_bytes.set(labels, current.memoryLimit);
    }
    if (current.memoryUsage !== null && context.metrics.container_memory_usage_bytes) {
      context.metrics.container_memory_usage_bytes.set(labels, current.memoryUsage);
    }
    if (
      current.memoryLimit !== null &&
      current.memoryUsage !== null &&
      !context.metrics.container_memory_available_bytes
    ) {
      context.metrics.container_memory_available_bytes = new client.Gauge({
        name: "container_memory_available_bytes",
        help: "Container memory limit minus current usage in bytes.",
        labelNames: common,
        registers: [registry],
      });
    }
    if (context.metrics.container_memory_available_bytes) {
      context.metrics.container_memory_available_bytes.set(
        labels,
        Math.max(0, current.memoryLimit - current.memoryUsage)
      );
    }
  }, context.config.collectionIntervalMs);
  context.containerInterval.unref();

  if (resources.cpuLimit !== null) context.metrics.container_cpu_limit_cores.set(labels, resources.cpuLimit);
  if (resources.memoryLimit !== null) context.metrics.container_memory_limit_bytes.set(labels, resources.memoryLimit);
  if (resources.memoryUsage !== null) context.metrics.container_memory_usage_bytes.set(labels, resources.memoryUsage);
  if (resources.memoryLimit !== null && resources.memoryUsage !== null) {
    context.metrics.container_memory_available_bytes = new client.Gauge({
      name: "container_memory_available_bytes",
      help: "Container memory limit minus current usage in bytes.",
      labelNames: common,
      registers: [registry],
    });
    context.metrics.container_memory_available_bytes.set(
      labels,
      Math.max(0, resources.memoryLimit - resources.memoryUsage)
    );
  }
}

module.exports = { registerContainerMetrics, detectContainerResources, resolveV2 };
