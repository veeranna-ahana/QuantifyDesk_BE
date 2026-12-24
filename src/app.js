const express = require("express");
const cors = require("cors");
const swaggerUi = require("swagger-ui-express");
const authRoutes = require("./routes/auth.routes");
const userRoutes = require("./routes/user.routes");
const projectRoutes = require("./routes/project.routes");
const taskRoutes = require("./routes/task.routes");
const dailyUpdateRoutes = require("./routes/dailyUpdate.routes");
const utilizationRoutes = require("./routes/utilization.routes");
const dashboardRoutes = require("./routes/dashboard.routes");
const assignmentRoutes = require("./routes/assignment.routes");
const notificationRoutes = require("./routes/notification.routes"); // ← NEW
const timesheetRoutes = require("./routes/timesheet.routes");
const reconRoutes = require("./routes/recon.routes");
const swaggerSpec = require("../helpers/swagerConfig/swagger");
const hrmsApis = require("./routes/hrms.routes");
const importProjectRoutes = require("./routes/importProject.routes"); // ← NEW
const guidelineRoutes = require("./routes/guideline.routes");
const serverRoutes = require("./routes/server.routes");
const projectDocumentChecklistRoutes = require("./routes/projectDocumentChecklist.routes");
const dailyReportsRoutes = require("./routes/dailyReports.routes");
const timesheetHrmsRoutes = require("./routes/projectTimesheet.routes");
const quantifyDashboardRoutes = require("./routes/quantifyDashboard.routes");
const memberDetailsRoutes = require("./routes/employees.routes");
const skillAnalyticsRoutes = require("./routes/skills.routes");
const timesheetHRMSExportRoutes = require("./routes/timesheetHRMS.routes"); // Import the timesheetHRMS routes

const app = express();

// #AMS STARTED
const monitoring = require("../monitoring");
const {
  infoLogger,
  errorLogger,
  logAmsError,
} = require("../middleware/logger");
const requestLogger = require("./middleware/requestLogger");

const monitor = monitoring.initialize({
  application: process.env.APP_NAME || "quantifydesk-backend",
  environment: process.env.APP_ENV || process.env.NODE_ENV || "unknown",
  version: process.env.APP_VERSION || require("../package.json").version,
  instance: process.env.APP_INSTANCE,
  metricsPath: process.env.METRICS_PATH || "/metrics",
  enabled: process.env.METRICS_ENABLED,
  collectionIntervalMs: process.env.METRICS_COLLECTION_INTERVAL_MS || 15000,
  collectors: {
    database: true,
  },
});

const {
  quantifyPool,
  masterPool,
  projectCodePool,
} = require("./config/db");

monitor.mysql(quantifyPool, {
  name: "quantify",
  dbType: "mysql",
  dbHost: process.env.DB_HOST,
  dbName: process.env.DB_NAME,
});
monitor.mysql(masterPool, {
  name: "master",
  dbType: "mysql",
  dbHost: process.env.MASTER_DB_HOST || process.env.DB_HOST,
  dbName: process.env.MASTER_DB_NAME || "master",
});
monitor.mysql(projectCodePool, {
  name: "project_code",
  dbType: "mysql",
  dbHost: process.env.PROJECT_CODE_DB_HOST || process.env.DB_HOST,
  dbName: process.env.PROJECT_CODE_DB_NAME || process.env.DB_NAME,
});

monitor.winston(infoLogger);
monitor.winston(errorLogger);
app.locals.amsReady = false;
app.use(
  monitor.http.middleware({
    exclusions: [monitor.metrics.path, "/api/health", "/ready"],
  }),
);
app.use(requestLogger);
// #AMS ENDED

// Dummy Test API
app.get("/", (req, res) => {
  res.status(200).json({
    success: true,
    message: "Server is running successfully",
    time: new Date(),
  });
});

app.get("/api/health", (req, res) => {
  res.status(200).json({
    status: "ok",
    service: "workquantify-backend",
    ip: "127.0.0.1",
    port: 7001,
    timestamp: new Date().toISOString(),
  });
});

// #AMS STARTED
app.get("/ready", (req, res) => {
  const ready = app.locals.amsReady === true;
  res.status(ready ? 200 : 503).json({
    status: ready ? "ready" : "not_ready",
  });
});

app.get(monitor.metrics.path, monitor.metrics.handler());
// #AMS ENDED

const { getCustomers } = require("./controller/project.controller");
const { authMiddleware } = require("./middleware/auth.middleware");

const allowedOrigins = process.env.ALLOWED_ORIGINS
  ? process.env.ALLOWED_ORIGINS.split(",")
      .map((origin) => origin.trim())
      .filter(Boolean)
  : [];

console.log("ALLOWED ORIGINS:", allowedOrigins);
console.log("BACKEND PORT:", process.env.PORT);

// const corsOptions = {
//   origin: [
//     "http://172.16.20.61:5173",
//     "http://localhost:5173",
//     "http://localhost:5173",
//   ],
//   methods: ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
//   allowedHeaders: ["Content-Type", "Authorization", "x-user-role"],
//   credentials: true,
// };

const corsOptions = {
  origin(origin, callback) {
    console.log("Incoming Origin:", origin);
    console.log("Allowed Origins:", allowedOrigins);
    if (!origin || allowedOrigins.includes(origin)) {
      return callback(null, true);
    }
    return callback(new Error("Origin is not allowed by CORS"));
  },
  credentials: true,
};

app.use(cors(corsOptions));
app.use(express.json());
app.use("/api-docs", swaggerUi.serve, swaggerUi.setup(swaggerSpec));
app.use("/api/auth", authRoutes);
app.use("/api/users", userRoutes);
app.use("/api/projects", projectRoutes);
app.use("/api/customers", authMiddleware, getCustomers);
app.use("/api/tasks", taskRoutes);
app.use("/api/daily-updates", dailyUpdateRoutes);
app.use("/api/utilization", utilizationRoutes);
app.use("/api/dashboard", dashboardRoutes);
app.use("/api/assignments", assignmentRoutes);
app.use("/api/notifications", notificationRoutes); // ← NEW
app.use("/api/timesheet", timesheetRoutes);
app.use("/api/recon", reconRoutes);
app.use("/api/import-project", importProjectRoutes); // ← NEW
app.use("/api/guidelines", guidelineRoutes);
app.use("/api/servers", serverRoutes);
app.use("/api/project-document-checklist", projectDocumentChecklistRoutes);
app.use("/api/import-project/dashboard", quantifyDashboardRoutes); // ← NEW
app.use("/api/hrms", hrmsApis);

app.use("/api/hrms", hrmsApis);
app.use("/api/daily-reports", dailyReportsRoutes);
app.use("/api/hrms", timesheetHrmsRoutes);
app.use("/api/employees", memberDetailsRoutes);
app.use("/api/skills", skillAnalyticsRoutes);
app.use("/api/timesheet", timesheetHRMSExportRoutes);
// Global error handler
app.use((err, req, res, next) => {
  // #AMS STARTED
  logAmsError(err, {
    request_id: req.id,
    method: req.method,
    route: req.route
      ? `${req.baseUrl}${req.route.path}`
      : req.baseUrl || "unmatched",
    status_code: err.status || 500,
  });
  // #AMS ENDED
  res
    .status(err.status || 500)
    .json({ message: err.message || "Internal server error" });
});

module.exports = app;
