const mysql = require("mysql2");
require("dotenv").config();

// Master DB pool used by login (master.emp) — same settings as db.js's master pool.
const pool = mysql.createPool({
  connectionLimit: 30,
  host: process.env.MASTER_DB_HOST || process.env.HOST_NAME || process.env.DB_HOST,
  user: process.env.MASTER_DB_USER || process.env.DB_USER,
  password: process.env.MASTER_DB_PASSWORD || process.env.DB_PASSWORD,
  database: process.env.MASTER_DB_NAME || "master",
  port: process.env.MASTER_DB_PORT ? Number(process.env.MASTER_DB_PORT) : 3306,
});

module.exports = { pool };