# Portable Node.js Prometheus Monitoring

This folder is application-independent and can be copied unchanged into another Node.js application. It uses only `prom-client` as an application dependency; the existing MySQL and Winston packages are optional integrations.

## Express initialization

```js
const monitoring = require("./monitoring");

const monitor = monitoring.initialize({
  application: process.env.APP_NAME,
  environment: process.env.APP_ENV,
  instance: process.env.APP_INSTANCE,
  version: process.env.APP_VERSION,
  metricsPath: process.env.METRICS_PATH || "/metrics",
  enabled: process.env.METRICS_ENABLED,
  collectionIntervalMs: process.env.METRICS_COLLECTION_INTERVAL_MS || 15000,
});

app.use(monitor.http.middleware({
  exclusions: ["/metrics", "/health"],
}));
app.get(monitor.metrics.path, monitor.metrics.handler());
```

Register the HTTP middleware before application routes and the `/metrics` route.

## Lifecycle

Call `monitor.markReady()` in the successful HTTP listen callback. Call `monitor.markStopping()` during SIGTERM, SIGINT or listen failure.

`application_ready_status` means successful HTTP readiness. `application_liveness_status` means the HTTP server lifecycle. Neither metric checks MySQL or external authentication services.

## MySQL

```js
const { pool, pool1 } = require("./dbConfig/connect");

monitor.mysql(pool, { dbType: "mysql", name: "hrms" });
monitor.mysql(pool1, { dbType: "mysql", name: "a2i" });
```

The adapter uses only public:

- `pool.query()` callbacks and returned `Query` events
- `pool.getConnection()` callbacks
- returned `connection.query()` calls
- `acquire`, `release` and `enqueue` pool events
- `pool.config.connectionLimit`

It does not read private MySQL pool arrays.

The installed `mysql@2.18.1` package has no `pool.promise()` API. Existing `pool.promise().query()` call sites are not instrumentable and are not silently rewritten by this module.

Pool-managed queries are tagged when created, preventing their internal connection query calls from being counted twice. A manually acquired connection query is counted once. Pool acquisition/release and query metrics are separate.

## Winston

```js
monitor.winston(logger);
```

The adapter adds one custom transport implementing Winston's public `Transport` interface. It counts one eligible logger event per logger call, not one event per output file transport.

It does not modify the existing logger's level, file transports, formats or rotation.

## Container metrics

Container metrics are registered only when reliable cgroup information is available.

- Cgroup v2: `/sys/fs/cgroup/cpu.max`, `memory.max`, `memory.current`
- Cgroup v1: controller-mounted directories from `/proc/self/mountinfo` and values in `cpu.cfs_*_us` and `memory.*_in_bytes`

Unlimited or missing limits are omitted. Host OS memory and CPU metrics are kept separate.

## Collector configuration

```js
monitoring.initialize({
  collectors: {
    application: true,
    http: true,
    process: true,
    system: true,
    disk: true,
    container: true,
    runtime: true,
    database: true,
    logging: true,
    security: true,
  },
});
```

Set unsupported or unnecessary collectors to `false`.

## Reusability

Internal monitoring files contain no application name, route, database credential, port or business logic. Copy this directory unchanged and supply labels, middleware, optional pool and logger registration, and lifecycle hooks from the destination application.
