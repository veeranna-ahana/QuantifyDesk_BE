function instrumentMysqlPool(context, pool, options = {}) {
  if (!pool || typeof pool.query !== "function") return;
  const dbType = String(options.dbType || "mysql");
  const poolName = String(options.name || "default");
  const connectionConfig = pool.config?.connectionConfig || pool.config || {};
  const dbLabels = {
    ...context.labels,
    db_type: dbType,
    db_host: String(options.dbHost || connectionConfig.host || "unknown"),
    db_name: String(options.dbName || connectionConfig.database || "unknown"),
  };

  if (!context.databaseObservedQueries) context.databaseObservedQueries = new WeakSet();
  if (!context.mysqlPools) context.mysqlPools = [];
  if (context.mysqlPools.includes(pool)) return;
  context.mysqlPools.push(pool);

  const limit = Number(pool.config?.connectionLimit);
  if (Number.isFinite(limit) && limit >= 0) {
    context.metrics.database_connections_max.set(dbLabels, limit);
  } else {
    context.metrics.database_connections_max.set(dbLabels, 10);
  }

  let activeConnections = 0;
  let waitingConnections = 0;
  context.metrics.database_connections_active.set(dbLabels, 0);
  context.metrics.database_connections_waiting.set(dbLabels, 0);

  pool.on("enqueue", () => {
    waitingConnections += 1;
    context.metrics.database_connections_waiting.set(dbLabels, waitingConnections);
  });
  pool.on("acquire", () => {
    if (waitingConnections > 0) {
      waitingConnections -= 1;
      context.metrics.database_connections_waiting.set(dbLabels, waitingConnections);
    }
    activeConnections += 1;
    context.metrics.database_connections_active.set(dbLabels, activeConnections);
  });
  pool.on("release", () => {
    activeConnections = Math.max(0, activeConnections - 1);
    context.metrics.database_connections_active.set(dbLabels, activeConnections);
  });

  const originalQuery = pool.query;
  pool.query = function instrumentedPoolQuery(...args) {
    const started = process.hrtime.bigint();
    const operation = inferOperation(args[0]);
    let result;

    try {
      result = originalQuery.apply(this, args);
    } catch (error) {
      observeDatabase(context, dbLabels, operation, started, error);
      throw error;
    }

    if (result && typeof result.once === "function") {
      context.databaseObservedQueries.add(result);
      instrumentQueryObject(context, result, dbLabels, operation, started);
    }
    return result;
  };

  const originalGetConnection = pool.getConnection;
  pool.getConnection = function instrumentedGetConnection(...args) {
    if (typeof args[args.length - 1] !== "function") {
      return originalGetConnection.apply(this, args);
    }

    const callback = args[args.length - 1];
    args[args.length - 1] = function instrumentedGetConnectionCallback(error, connection) {
      if (!error && connection) instrumentManualConnection(context, connection, dbLabels);
      return callback.apply(this, arguments);
    };
    return originalGetConnection.apply(this, args);
  };

  return { dbType, poolName };
}

function instrumentManualConnection(context, connection, dbLabels) {
  if (!connection || typeof connection.query !== "function") return;
  if (connection.__a2iMonitoringInstrumented) return;

  const originalQuery = connection.query;
  connection.query = function instrumentedConnectionQuery(...args) {
    if (args[0] && typeof args[0] === "object" &&
        context.databaseObservedQueries?.has(args[0])) {
      return originalQuery.apply(this, args);
    }

    const started = process.hrtime.bigint();
    const operation = inferOperation(args[0]);
    let result;
    try {
      result = originalQuery.apply(this, args);
    } catch (error) {
      observeDatabase(context, dbLabels, operation, started, error);
      throw error;
    }

    if (result && typeof result.once === "function") {
      context.databaseObservedQueries?.add(result);
      instrumentQueryObject(context, result, dbLabels, operation, started);
    }
    return result;
  };
  connection.__a2iMonitoringInstrumented = true;
}

function instrumentQueryObject(context, query, dbLabels, operation, started) {
  let settled = false;
  function complete(error) {
    if (settled) return;
    settled = true;
    observeDatabase(context, dbLabels, operation, started, error || null);
  }
  query.once("error", complete);
  query.once("end", () => complete(null));
}

function observeDatabase(context, dbLabels, operation, started, error) {
  const elapsed = Number(process.hrtime.bigint() - started) / 1e9;
  const status = error ? "error" : "success";
  const labels = { ...dbLabels, operation, status };
  context.metrics.database_operations_total.inc(labels);
  context.metrics.database_operation_duration_seconds.observe(labels, elapsed);
  if (error) {
    context.metrics.database_errors_total.inc({
      ...dbLabels,
      operation,
    });
  }
}

function inferOperation(sql) {
  if (typeof sql !== "string") return "other";
  const match = sql.trim().match(/^([a-z]+)/i);
  if (!match) return "other";
  const operation = match[1].toLowerCase();
  return ["select", "insert", "update", "delete", "call"].includes(operation)
    ? operation
    : "other";
}

module.exports = {
  instrumentMysqlPool,
  instrumentManualConnection,
  inferOperation,
};
