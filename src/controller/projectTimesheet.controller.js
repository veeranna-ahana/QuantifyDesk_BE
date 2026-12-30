const { query } = require("../config/db");
const { runHrmsSync } = require("../../services/hrmsSyncService");
const { fetchAllEmployeesFromHrms } = require('../../services/hrmsService');
const { pmsGet } = require("../../helpers/pmsHelper");
const { getUatToken } = require("../../helpers/pmsTokenStore");

const APP_DEV_DESIGNATION = 'Application Development';
const isAppDevEmployee = (employee) =>
  String(employee?.Employee_Designation || '')
    .trim()
    .toLowerCase()
    .includes(APP_DEV_DESIGNATION.toLowerCase());

// ─────────────────────────────────────────────────────────────────────────────
// POST /api/hrms/sync-timesheets  (manual trigger — same as cron)
// ─────────────────────────────────────────────────────────────────────────────
const syncHrmsTimesheets = async (req, res) => {
  try {
    const projectCodes = req.body?.projectCodes;
    const result = await runHrmsSync(projectCodes);

    return res.status(200).json({ success: true, ...result });
  } catch (err) {
    console.error("❌ syncHrmsTimesheets error:", err.message);
    return res.status(500).json({
      success: false,
      message: "Failed to sync HRMS timesheets",
      error: err.message,
    });
  }
};

// ─────────────────────────────────────────────────────────────────────────────
// GET /api/hrms/timesheets  (read back what's stored)
// ─────────────────────────────────────────────────────────────────────────────
const getHrmsTimesheets = async (req, res) => {
  try {
    const {
      project_code,
      projectcategory_code,
      employee_id,
      from_date,
      to_date,
    } = req.query;

    const conditions = [];
    const params = [];

    if (project_code) {
      conditions.push("project_code = ?");
      params.push(project_code);
    }
    if (projectcategory_code) {
      conditions.push("projectcategory_code = ?");
      params.push(projectcategory_code);
    }
    if (employee_id) {
      conditions.push("employee_id = ?");
      params.push(employee_id);
    }
    if (from_date) {
      conditions.push("from_date >= ?");
      params.push(from_date);
    }
    if (to_date) {
      conditions.push("to_date <= ?");
      params.push(to_date);
    }

    const where = conditions.length ? `WHERE ${conditions.join(" AND ")}` : "";

    const rows = await query(
      `SELECT * FROM hrms_timesheet ${where} ORDER BY from_date DESC, employee_name LIMIT 1000`,
      params,
    );

    return res
      .status(200)
      .json({ success: true, count: rows.length, data: rows });
  } catch (err) {
    console.error("❌ getHrmsTimesheets error:", err.message);
    return res.status(500).json({
      success: false,
      message: "Failed to load HRMS timesheets",
      error: err.message,
    });
  }
};

// ─────────────────────────────────────────────────────────────────────────────
// GET /api/hrms/timesheets-by-category-grouped?projectcategory_code=NBD3011
// Same filter as timesheets-by-category, but rolls up each employee's rows
// into a single object with aggregated dates and hours.
// ─────────────────────────────────────────────────────────────────────────────
// Extracted so callers OTHER than the HTTP route (e.g. importProject.controller.js's
// getProjectView, which needs real logged-hours per employee for Project Overview) can get the
// same grouped-by-employee HRMS data without an internal HTTP round-trip. Returns the plain data
// object the route below sends as JSON — no req/res here.
async function fetchCategoryTimesheetsGroupedByEmployee(
  projectcategory_code,
  filters = {},
) {
  if (!projectcategory_code) {
    return {
      success: false,
      message: "projectcategory_code is required",
    };
  }

  // ─── Optional filters ──────────────────────────────────────────────────
  const employeeNameFilter = String(filters.employee_name || "").trim();
  const projectNameFilter  = String(filters.project_name || "").trim();
  const categoryNameFilter = String(filters.projectcategory_name || "").trim();
  const fromDateFilter     = String(filters.from_date || "").trim(); // YYYY-MM-DD
  const toDateFilter       = String(filters.to_date || "").trim();   // YYYY-MM-DD

  // ─── Build query with optional filters ─────────────────────────────────
  let sql = `
    SELECT *
      FROM hrms_timesheet
     WHERE projectcategory_code = ?
  `;
  const params = [projectcategory_code];

  if (employeeNameFilter) {
    sql += ` AND employee_name LIKE ?`;
    params.push(`%${employeeNameFilter}%`);
  }
  if (projectNameFilter) {
    sql += ` AND project_name LIKE ?`;
    params.push(`%${projectNameFilter}%`);
  }
  if (categoryNameFilter) {
    sql += ` AND projectcategory_name LIKE ?`;
    params.push(`%${categoryNameFilter}%`);
  }
  if (fromDateFilter) {
    sql += ` AND to_date >= ?`;   // overlap: row's end >= filter start
    params.push(fromDateFilter);
  }
  if (toDateFilter) {
    sql += ` AND from_date <= ?`; // overlap: row's start <= filter end
    params.push(toDateFilter);
  }
  // Newest sync last per duplicate key
  sql += ` ORDER BY employee_id, from_date, to_date, synced_at ASC, timesheet_id ASC`;

  const rawRows = await query(sql, params);

  // ─── 2b. DEDUPE: keep latest sync per logical timesheet entry ──────────
  // A "logical entry" = same employee + project + category + from_date + to_date.
  // (number_of_hours is intentionally NOT part of the key — revisions that
  //  change hours create a new row due to the unique constraint, and we
  //  want only the newest of those revisions.)
  const dedupeKey = (r) =>
    [
      String(r.employee_id ?? "").trim(),
      String(r.project_code ?? "").trim(),
      String(r.projectcategory_code ?? "").trim(),
      String(r.from_date ?? "").slice(0, 10),
      String(r.to_date ?? "").slice(0, 10),
    ].join("|");

  const latestByKey = new Map();
  for (const r of rawRows) {
    const k = dedupeKey(r);
    const prev = latestByKey.get(k);
    if (!prev) {
      latestByKey.set(k, r);
      continue;
    }
    const prevSynced = prev.synced_at ? new Date(prev.synced_at).getTime() : 0;
    const currSynced = r.synced_at ? new Date(r.synced_at).getTime() : 0;
    if (currSynced > prevSynced) {
      latestByKey.set(k, r);
    } else if (currSynced === prevSynced) {
      const prevId = Number(prev.timesheet_id) || 0;
      const currId = Number(r.timesheet_id) || 0;
      if (currId > prevId) latestByKey.set(k, r);
    }
  }
  const rows = [...latestByKey.values()];

  if (rows.length === 0) {
    return {
      success: true,
      projectcategory_code,
      applied_filters: {
        employee_name: employeeNameFilter || null,
        project_name: projectNameFilter || null,
        projectcategory_name: categoryNameFilter || null,
        from_date: fromDateFilter || null,
        to_date: toDateFilter || null,
      },
      count: 0,
      total_hours: 0,
      approved_hours: 0,
      pending_hours: 0,
      rejected_hours: 0,
      total_entries: 0,
      total_employees: 0,
      data: [],
    };
  }

  // ─── Aggregation accumulators ──────────────────────────────────────────
  const map = new Map();

  let grandTotalHours = 0;
  let grandApprovedHours = 0;
  let grandPendingHours = 0;
  let grandRejectedHours = 0;
  let grandTotalEntries = 0;

  for (const r of rows) {
    const hours = Number(r.number_of_hours) || 0;
    const status = (r.approval_status || "").trim();

    // Grand totals across all rows
    grandTotalHours += hours;
    grandTotalEntries += 1;

    if (status === "Approved") grandApprovedHours += hours;
    else if (status === "Pending") grandPendingHours += hours;
    else if (status === "Rejected") grandRejectedHours += hours;

    // ─── Per-employee aggregation ───
    const key = r.employee_id;

    if (!map.has(key)) {
      map.set(key, {
        employee_id: r.employee_id,
        employee_name: r.employee_name,
        designation: r.designation,
        department: r.department,
        employee_email: r.employee_email,
        employee_phone: r.employee_phone,
        reporting_manager: r.reporting_manager,
        employment_type: r.employment_type,

        project_code: r.project_code,
        project_name: r.project_name,
        projectcategory_code: r.projectcategory_code,
        projectcategory_name: r.projectcategory_name,

        from_date: r.from_date,
        to_date: r.to_date,
        total_hours: hours,
        approved_hours: status === "Approved" ? hours : 0,
        pending_hours: status === "Pending" ? hours : 0,
        rejected_hours: status === "Rejected" ? hours : 0,
        entries: 1,

        approved: status === "Approved" ? 1 : 0,
        pending: status === "Pending" ? 1 : 0,
        rejected: status === "Rejected" ? 1 : 0,
        last_submitted_on: r.submitted_on || null,
        last_approved_by: r.approved_by || null,
        last_approved_on: r.approved_on || null,
        last_entry_status: status,
        last_entire_approved_on:
          status === "Approved" ? (r.approved_on || null) : null,
      });
    } else {
      const a = map.get(key);

      if (r.from_date < a.from_date) a.from_date = r.from_date;
      if (r.to_date > a.to_date) a.to_date = r.to_date;

      a.total_hours += hours;
      a.entries += 1;

      if (status === "Approved") {
        a.approved += 1;
        a.approved_hours += hours;
      } else if (status === "Pending") {
        a.pending += 1;
        a.pending_hours += hours;
      } else if (status === "Rejected") {
        a.rejected += 1;
        a.rejected_hours += hours;
      }
      // keep the most recent submitted_on
      if (
        r.submitted_on &&
        (!a.last_submitted_on || r.submitted_on > a.last_submitted_on)
      ) {
        a.last_submitted_on = r.submitted_on;
      }

      if (
        r.approved_on &&
        (!a.last_approved_on || r.approved_on > a.last_approved_on)
      ) {
        a.last_approved_on = r.approved_on;
        a.last_approved_by = r.approved_by || null;
      }

      // Track the latest entry's status, and derive the
      // "last entire approval" date from it
      a.last_entry_status = status;
      a.last_entire_approved_on =
        status === "Approved" ? (r.approved_on || null) : null;
    }
  }

  // ─── Finalize per-employee rows ────────────────────────────────────────
  const round2 = (n) => Math.round(n * 100) / 100;

  const data = [...map.values()].map((a) => {
    const overall =
      a.pending > 0
        ? "Pending"
        : a.rejected > 0
          ? "Rejected"
          : a.approved === a.entries
            ? "Approved"
            : "Mixed";
    const { last_entry_status, ...rest } = a;
    return {
      ...rest,
      total_hours: round2(a.total_hours),
      approved_hours: round2(a.approved_hours),
      pending_hours: round2(a.pending_hours),
      rejected_hours: round2(a.rejected_hours),
      overall_status: overall,
    };
  });

  // ─── Result ──────────────────────────────────────────────────────────────
  return {
    success: true,
    projectcategory_code,
    applied_filters: {
      employee_name: employeeNameFilter || null,
      project_name: projectNameFilter || null,
      projectcategory_name: categoryNameFilter || null,
      from_date: fromDateFilter || null,
      to_date: toDateFilter || null,
    },
    count: data.length,
    total_hours: round2(grandTotalHours),
    approved_hours: round2(grandApprovedHours),
    pending_hours: round2(grandPendingHours),
    rejected_hours: round2(grandRejectedHours),
    total_entries: grandTotalEntries,
    total_employees: data.length,
    data,
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// GET /api/hrms/timesheets-by-category-grouped?projectcategory_code=NBD3011
// Optional: employee_name, project_name, projectcategory_name, from_date, to_date
// ─────────────────────────────────────────────────────────────────────────────
const getCategoryTimesheetsGroupedByEmployee = async (req, res) => {
  try {
    const {
      projectcategory_code,
      employee_name,
      project_name,
      projectcategory_name,
      from_date,
      to_date,
    } = req.query;

    const result = await fetchCategoryTimesheetsGroupedByEmployee(
      projectcategory_code,
      { employee_name, project_name, projectcategory_name, from_date, to_date },
    );

    const status = result.success === false ? 400 : 200;
    return res.status(status).json(result);
  } catch (err) {
    console.error(
      "❌ getCategoryTimesheetsGroupedByEmployee error:",
      err.message,
    );
    return res.status(500).json({
      success: false,
      message: "Failed to load grouped timesheets by category",
      error: err.message,
    });
  }
};


//Timesheet report api
const getAllCategoriesTimesheetsReport = async (req, res) => {
  try {
    const includeEmpty = String(req.query.include_empty || '').toLowerCase() === 'true';

    const rows = await query(
      `SELECT DISTINCT sub_category
         FROM project_info
        WHERE sub_category IS NOT NULL AND TRIM(sub_category) <> ''
        ORDER BY sub_category`
    );

    const categories = rows.map((r) => r.sub_category);
    const results = [];

    for (const code of categories) {
      const result = await fetchCategoryTimesheetsGroupedByEmployee(code);
      if (!includeEmpty && (result?.count ?? 0) === 0) continue;
      results.push({
        projectcategory_code: code,
        count: result?.count ?? 0,
        totals: {
          total_hours: result?.total_hours ?? 0,
          approved_hours: result?.approved_hours ?? 0,
          pending_hours: result?.pending_hours ?? 0,
          rejected_hours: result?.rejected_hours ?? 0,
          total_entries: result?.total_entries ?? 0,
          total_employees: result?.total_employees ?? 0,
        },
        data: result?.data ?? [],
      });
    }

    // Grand totals
    const grand = { total_hours: 0, approved_hours: 0, pending_hours: 0, rejected_hours: 0, total_entries: 0, total_employees: 0 };
    const empSet = new Set();
    for (const r of results) {
      grand.total_hours     += r.totals.total_hours;
      grand.approved_hours  += r.totals.approved_hours;
      grand.pending_hours   += r.totals.pending_hours;
      grand.rejected_hours  += r.totals.rejected_hours;
      grand.total_entries   += r.totals.total_entries;
      for (const e of r.data) if (e.employee_id) empSet.add(e.employee_id);
    }
    grand.total_employees = empSet.size;
    for (const k of ['total_hours','approved_hours','pending_hours','rejected_hours']) {
      grand[k] = Math.round(grand[k] * 100) / 100;
    }

    return res.status(200).json({
      success: true,
      total_categories: results.length,
      totals: grand,
      categories: results,
    });
  } catch (err) {
    console.error('❌ getAllCategoriesTimesheetsReport error:', err.message);
    return res.status(500).json({
      success: false,
      message: 'Failed to load all-categories timesheet report',
      error: err.message,
    });
  }
};

// ─────────────────────────────────────────────────────────────────────────────
// GET /api/hrms/timesheets-app-dev-designation-report
//
// Aggregates hrms_timesheet rows for every active Delivery employee whose
// designation contains "Application Development" (case-insensitive).
// ─────────────────────────────────────────────────────────────────────────────
const getAppDevDesignationTimesheetsReport = async (req, res) => {
  try {
    const includeEmpty = String(req.query.include_empty || '').toLowerCase() === 'true';

    // ─── 0. Optional filters ─────────────────────────────────────────────
    const employeeIdFilter   = String(req.query.employee_id || '').trim();
    const projectNameFilter  = String(req.query.project_name || '').trim();
    const categoryNameFilter = String(req.query.projectcategory_name || '').trim();
    const fromDateFilter     = String(req.query.from_date || '').trim(); // YYYY-MM-DD
    const toDateFilter       = String(req.query.to_date || '').trim();   // YYYY-MM-DD

    // ─── 1. Fetch all HRMS employees ─────────────────────────────────────
    const allEmployees = await fetchAllEmployeesFromHrms();

    let matchedEmployees = allEmployees.filter(isAppDevEmployee);

    if (employeeIdFilter) {
      const needle = employeeIdFilter.toLowerCase();
      matchedEmployees = matchedEmployees.filter(
        (e) => String(e.Employee_ID || '').trim().toLowerCase() === needle
      );
    }

    if (matchedEmployees.length === 0) {
      return res.status(200).json({
        success: true,
        total_entries: 0,
        totals: {
          total_hours: 0, approved_hours: 0, pending_hours: 0,
          rejected_hours: 0, total_entries: 0, total_employees: 0,
        },
        data: [],
      });
    }

    const empIds = matchedEmployees.map((e) => e.Employee_ID).filter(Boolean);
    const placeholders = empIds.map(() => '?').join(',');

    // ─── 2. Pull timesheet rows (with optional filters) ──────────────────
    let sql = `
      SELECT *
        FROM hrms_timesheet
       WHERE employee_id IN (${placeholders})
    `;
    const params = [...empIds];

    if (projectNameFilter) {
      sql += ` AND project_name LIKE ?`;
      params.push(`%${projectNameFilter}%`);
    }
    if (categoryNameFilter) {
      sql += ` AND projectcategory_name LIKE ?`;
      params.push(`%${categoryNameFilter}%`);
    }
    if (fromDateFilter) {
      sql += ` AND to_date >= ?`;
      params.push(fromDateFilter);
    }
    if (toDateFilter) {
      sql += ` AND from_date <= ?`;
      params.push(toDateFilter);
    }
    // Order so the last row per duplicate key is the newest sync
    sql += ` ORDER BY employee_id, projectcategory_code, from_date,
                    to_date, synced_at ASC, timesheet_id ASC`;

    const rawRows = await query(sql, params);

    // ─── 2b. DEDUPE: keep only the latest sync per logical timesheet entry
    // A "logical entry" = same employee + project + category + from_date + to_date.
    // (number_of_hours is intentionally NOT part of the key — revisions that
    //  change hours create a new row due to the unique constraint, and we
    //  want only the newest of those revisions.)
    const dedupeKey = (r) =>
      [
        String(r.employee_id ?? '').trim(),
        String(r.project_code ?? '').trim(),
        String(r.projectcategory_code ?? '').trim(),
        String(r.from_date ?? '').slice(0, 10),
        String(r.to_date ?? '').slice(0, 10),
      ].join('|');

    const latestByKey = new Map();
    for (const r of rawRows) {
      const k = dedupeKey(r);
      const prev = latestByKey.get(k);
      if (!prev) {
        latestByKey.set(k, r);
        continue;
      }
      // Compare by synced_at, then timesheet_id as tiebreaker
      const prevSynced = prev.synced_at ? new Date(prev.synced_at).getTime() : 0;
      const currSynced = r.synced_at ? new Date(r.synced_at).getTime() : 0;
      if (currSynced > prevSynced) {
        latestByKey.set(k, r);
      } else if (currSynced === prevSynced) {
        const prevId = Number(prev.timesheet_id) || 0;
        const currId = Number(r.timesheet_id) || 0;
        if (currId > prevId) latestByKey.set(k, r);
      }
    }
    const rows = [...latestByKey.values()];

    // Map HRMS records for metadata
    const hrmsById = new Map();
    for (const e of matchedEmployees) {
      if (e.Employee_ID) hrmsById.set(String(e.Employee_ID).trim(), e);
    }

    // ─── 3. Group by (employee_id + projectcategory_code) ────────────────
    const byProject = new Map();
    const round2 = (n) => Math.round(n * 100) / 100;

    for (const r of rows) {
      const empId = r.employee_id;
      const category = r.projectcategory_code || 'NA';
      const key = `${empId}|${category}`;

      if (!byProject.has(key)) {
        const hrms = hrmsById.get(String(empId).trim()) || {};
        byProject.set(key, {
          employee_id: empId,
          employee_name: r.employee_name || hrms.Employee_Name || null,
          designation: hrms.Employee_Designation || null,
          department: hrms.Name_of_Department || null,
          employee_email: hrms.Employee_Official_Email_ID || null,
          employee_phone: hrms.Employee_Phone || null,
          reporting_manager: hrms.Reporting_Manager_Name || null,
          employment_type: hrms.Employment_Type || null,
          doj: hrms.DOJ || null,

          project_code: r.project_code || null,
          project_name: r.project_name || null,
          projectcategory_code: category,
          projectcategory_name: r.projectcategory_name || null,

          from_date: r.from_date,
          to_date: r.to_date,

          total_hours: 0,
          approved_hours: 0,
          pending_hours: 0,
          rejected_hours: 0,

          entries: 0,
          approved: 0,
          pending: 0,
          rejected: 0,

          last_submitted_on: r.submitted_on || null,
          last_approved_by: r.approved_by || null,
          last_approved_on: r.approved_on || null,
        });
      }

      const a = byProject.get(key);
      const hours = Number(r.number_of_hours) || 0;
      const status = (r.approval_status || '').trim();

      a.total_hours += hours;
      a.entries += 1;

      if (status === 'Approved') { a.approved += 1; a.approved_hours += hours; }
      else if (status === 'Pending') { a.pending += 1; a.pending_hours += hours; }
      else if (status === 'Rejected') { a.rejected += 1; a.rejected_hours += hours; }

      if (r.from_date && (!a.from_date || r.from_date < a.from_date)) a.from_date = r.from_date;
      if (r.to_date && (!a.to_date || r.to_date > a.to_date)) a.to_date = r.to_date;

      if (r.submitted_on && (!a.last_submitted_on || r.submitted_on > a.last_submitted_on)) {
        a.last_submitted_on = r.submitted_on;
      }
      if (r.approved_on && (!a.last_approved_on || r.approved_on > a.last_approved_on)) {
        a.last_approved_on = r.approved_on;
        a.last_approved_by = r.approved_by || null;
      }
    }

    // ─── 4. Finalize objects ─────────────────────────────────────────────
    const results = [];
    for (const a of byProject.values()) {
      const overallStatus =
        a.pending > 0 ? 'Pending'
        : a.rejected > 0 ? 'Rejected'
        : a.approved === a.entries ? 'Approved'
        : 'Mixed';

      if (!includeEmpty && a.entries === 0) continue;

      results.push({
        ...a,
        total_hours: round2(a.total_hours),
        approved_hours: round2(a.approved_hours),
        pending_hours: round2(a.pending_hours),
        rejected_hours: round2(a.rejected_hours),
        overall_status: overallStatus,
      });
    }

    results.sort((a, b) => {
      const nameCompare = String(a.employee_name).localeCompare(String(b.employee_name));
      if (nameCompare !== 0) return nameCompare;
      return b.total_hours - a.total_hours;
    });

    // ─── 5. Grand totals ─────────────────────────────────────────────────
    const grand = {
      total_hours: 0,
      approved_hours: 0,
      pending_hours: 0,
      rejected_hours: 0,
      total_entries: 0,
      total_employees: new Set(results.map(r => r.employee_id)).size,
    };

    for (const r of results) {
      grand.total_hours     += r.total_hours;
      grand.approved_hours  += r.approved_hours;
      grand.pending_hours   += r.pending_hours;
      grand.rejected_hours  += r.rejected_hours;
      grand.total_entries   += r.entries;
    }
    grand.total_hours     = round2(grand.total_hours);
    grand.approved_hours  = round2(grand.approved_hours);
    grand.pending_hours   = round2(grand.pending_hours);
    grand.rejected_hours  = round2(grand.rejected_hours);

    // ─── 6. Response ─────────────────────────────────────────────────────
    return res.status(200).json({
      success: true,
      filter: {
        applied: {
          designation: APP_DEV_DESIGNATION,
          employee_id: employeeIdFilter || null,
          project_name: projectNameFilter || null,
          projectcategory_name: categoryNameFilter || null,
          from_date: fromDateFilter || null,
          to_date: toDateFilter || null,
        },
      },
      totals: grand,
      data: results,
    });
  } catch (err) {
    console.error('❌ getAppDevDesignationTimesheetsReport error:', err.message);
    return res.status(500).json({
      success: false,
      message: 'Failed to load App-Dev designation timesheet report',
      error: err.message,
    });
  }
};

const getProjectWiseSummary = async (req, res) => {
  try {
    // ─── 1. Resolve Token ────────────────────────────────────────────────
    const uatToken =
      getUatToken(req.user?.emp_id) || process.env.PMS_SERVICE_TOKEN || null;

    if (!uatToken) {
      return res.status(401).json({
        success: false,
        message: 'No PMS session found. Please log in again.',
      });
    }

    // ─── 2. Fetch Application Development employees ──────────────────────
    const allEmployees = await fetchAllEmployeesFromHrms();
    const appDevEmployees = allEmployees.filter(isAppDevEmployee);

    const empIds = appDevEmployees
      .map((e) => String(e.Employee_ID || '').trim())
      .filter(Boolean);

    if (empIds.length === 0) {
      return res.status(200).json({
        title: 'Project wise summary (App Dev)',
        totalRecords: 0,
        projects: [],
      });
    }

    // ─── 3. Fetch raw rows (dedupe happens in JS) ────────────────────────
    const placeholders = empIds.map(() => '?').join(',');

    const rawRows = await query(
      `SELECT *
         FROM hrms_timesheet
        WHERE projectcategory_code IS NOT NULL
          AND TRIM(projectcategory_code) <> ''
          AND projectcategory_code <> 'NA'
          AND employee_id IN (${placeholders})
        ORDER BY projectcategory_code, from_date, to_date,
                 synced_at ASC, timesheet_id ASC`,
      empIds
    );

    // ─── 3b. DEDUPE: keep latest sync per logical entry ──────────────────
    const dedupeKey = (r) =>
      [
        String(r.employee_id ?? '').trim(),
        String(r.project_code ?? '').trim(),
        String(r.projectcategory_code ?? '').trim(),
        String(r.from_date ?? '').slice(0, 10),
        String(r.to_date ?? '').slice(0, 10),
      ].join('|');

    const latestByKey = new Map();
    for (const r of rawRows) {
      const k = dedupeKey(r);
      const prev = latestByKey.get(k);
      if (!prev) {
        latestByKey.set(k, r);
        continue;
      }
      const prevSynced = prev.synced_at ? new Date(prev.synced_at).getTime() : 0;
      const currSynced = r.synced_at ? new Date(r.synced_at).getTime() : 0;
      if (currSynced > prevSynced) {
        latestByKey.set(k, r);
      } else if (currSynced === prevSynced) {
        const prevId = Number(prev.timesheet_id) || 0;
        const currId = Number(r.timesheet_id) || 0;
        if (currId > prevId) latestByKey.set(k, r);
      }
    }
    const rows = [...latestByKey.values()];

    if (rows.length === 0) {
      return res.status(200).json({
        title: 'Project wise summary (App Dev)',
        totalRecords: 0,
        projects: [],
      });
    }

    // ─── 4. Aggregate in JS (per projectcategory_code) ───────────────────
    const round2 = (n) => Math.round(n * 100) / 100;

    const byCategory = new Map();
    for (const r of rows) {
      const code = r.projectcategory_code;
      if (!byCategory.has(code)) {
        byCategory.set(code, {
          projectcategory_code: code,
          projectcategory_name: r.projectcategory_name || null,
          parent_project_code: r.project_code || null,
          employees: new Set(),
          total_hours: 0,
          first_date: r.from_date || null,
        });
      }
      const agg = byCategory.get(code);
      // Keep a non-null name / parent code (prefer first non-null seen)
      if (!agg.projectcategory_name && r.projectcategory_name) {
        agg.projectcategory_name = r.projectcategory_name;
      }
      if (!agg.parent_project_code && r.project_code) {
        agg.parent_project_code = r.project_code;
      }
      agg.employees.add(r.employee_id);
      agg.total_hours += Number(r.number_of_hours) || 0;
      if (r.from_date && (!agg.first_date || r.from_date < agg.first_date)) {
        agg.first_date = r.from_date;
      }
    }

    // ─── 5. Fetch PMS Projects for customer_name ─────────────────────────
    let pmsProjects = [];
    try {
      const rawPms = await pmsGet(uatToken, '/api/pms/getAllProjects');
      pmsProjects = Array.isArray(rawPms?.projects)
        ? rawPms.projects
        : Array.isArray(rawPms?.data?.projects)
        ? rawPms.data.projects
        : [];
    } catch (err) {
      console.warn('⚠️ PMS getAllProjects failed, customer_name will be null:', err.message);
    }

    // ─── 6. Merge and Format ─────────────────────────────────────────────
    const monthNames = [
      'January', 'February', 'March', 'April', 'May', 'June',
      'July', 'August', 'September', 'October', 'November', 'December',
    ];

    const projects = [...byCategory.values()]
      .map((r) => {
        const code = r.projectcategory_code;
        const hrmsName = String(r.projectcategory_name || '').toLowerCase();

        const pmsProj = pmsProjects.find((p) => {
          if (!p.project_title) return false;
          const title = p.project_title.toLowerCase();
          if (title === hrmsName) return true;
          if (title.includes(code.toLowerCase()) || hrmsName.includes(code.toLowerCase())) return true;
          const cleanTitle = title.replace(/[^a-z0-9]/g, ' ');
          const cleanHrms = hrmsName.replace(/[^a-z0-9]/g, ' ');
          if (cleanTitle.includes('work quantify') && cleanHrms.includes('work quantify')) return true;
          return false;
        });

        let firstMonthSeen = 'N/A';
        if (r.first_date) {
          const d = new Date(r.first_date);
          if (!isNaN(d)) firstMonthSeen = monthNames[d.getMonth()];
        }

        return {
          projectCode: code,
          projectName: r.projectcategory_name,
          customerName: pmsProj?.customer_name || null,
          memberWorked: r.employees.size,
          totalHours: round2(r.total_hours),
          firstMonthSeen,
          parentCategory: r.parent_project_code,
        };
      })
      .sort((a, b) => b.totalHours - a.totalHours);

    // ─── 7. Response ─────────────────────────────────────────────────────
    return res.status(200).json({
      title: 'Project wise summary (App Dev)',
      totalRecords: projects.length,
      projects,
    });
  } catch (err) {
    console.error('❌ getProjectWiseSummary error:', err.message);
    return res.status(500).json({
      success: false,
      message: 'Failed to load project-wise summary',
      error: err.message,
    });
  }
};
const getResourceBreakdown = async (req, res) => {
  try {
    // ─── 1. Resolve Token ────────────────────────────────────────────────
    const uatToken =
      getUatToken(req.user?.emp_id) || process.env.PMS_SERVICE_TOKEN || null;

    if (!uatToken) {
      return res.status(401).json({
        success: false,
        message: 'No PMS session found. Please log in again.',
      });
    }

    // ─── 2. Fetch Application Development employees ──────────────────────
    const allEmployees = await fetchAllEmployeesFromHrms();
    const appDevEmployees = allEmployees.filter(isAppDevEmployee);

    const empIds = appDevEmployees
      .map((e) => String(e.Employee_ID || '').trim())
      .filter(Boolean);

    if (empIds.length === 0) {
      return res.status(200).json({
        title: 'Resource breakdown',
        totalRecords: 0,
        resources: [],
      });
    }

    // Map for quick name lookup
    const hrmsById = new Map();
    for (const e of appDevEmployees) {
      const id = String(e.Employee_ID || '').trim();
      if (id) hrmsById.set(id, e);
    }

    const placeholders = empIds.map(() => '?').join(',');

    // ─── 3. Fetch raw timesheet rows (dedupe happens in JS) ──────────────
    const rawRows = await query(
      `SELECT *
         FROM hrms_timesheet
        WHERE projectcategory_code IS NOT NULL
          AND TRIM(projectcategory_code) <> ''
          AND projectcategory_code <> 'NA'
          AND employee_id IN (${placeholders})
        ORDER BY projectcategory_code, employee_id, from_date, to_date,
                 synced_at ASC, timesheet_id ASC`,
      empIds
    );

    // ─── 3b. DEDUPE: keep latest sync per logical entry ──────────────────
    const dedupeKey = (r) =>
      [
        String(r.employee_id ?? '').trim(),
        String(r.project_code ?? '').trim(),
        String(r.projectcategory_code ?? '').trim(),
        String(r.from_date ?? '').slice(0, 10),
        String(r.to_date ?? '').slice(0, 10),
      ].join('|');

    const latestByKey = new Map();
    for (const r of rawRows) {
      const k = dedupeKey(r);
      const prev = latestByKey.get(k);
      if (!prev) {
        latestByKey.set(k, r);
        continue;
      }
      const prevSynced = prev.synced_at ? new Date(prev.synced_at).getTime() : 0;
      const currSynced = r.synced_at ? new Date(r.synced_at).getTime() : 0;
      if (currSynced > prevSynced) {
        latestByKey.set(k, r);
      } else if (currSynced === prevSynced) {
        const prevId = Number(prev.timesheet_id) || 0;
        const currId = Number(r.timesheet_id) || 0;
        if (currId > prevId) latestByKey.set(k, r);
      }
    }
    const rows = [...latestByKey.values()];

    if (rows.length === 0) {
      return res.status(200).json({
        title: 'Resource breakdown',
        totalRecords: 0,
        resources: [],
      });
    }

    // ─── 4. Aggregate in JS (per projectcategory_code + employee_id) ─────
    const round2 = (n) => Math.round(n * 100) / 100;

    const byEmpProject = new Map();
    for (const r of rows) {
      const code = r.projectcategory_code;
      const empId = r.employee_id;
      const key = `${code}|${empId}`;
      const hours = Number(r.number_of_hours) || 0;
      const status = (r.approval_status || '').trim();

      if (!byEmpProject.has(key)) {
        byEmpProject.set(key, {
          projectcategory_code: code,
          projectcategory_name: r.projectcategory_name || null,
          parent_project_code: r.project_code || null,
          employee_id: empId,
          employee_name: r.employee_name || null,
          total_hours: 0,
          approved_hours: 0,
          pending_hours: 0,
          rejected_hours: 0,
        });
      }
      const agg = byEmpProject.get(key);
      if (!agg.projectcategory_name && r.projectcategory_name) {
        agg.projectcategory_name = r.projectcategory_name;
      }
      if (!agg.parent_project_code && r.project_code) {
        agg.parent_project_code = r.project_code;
      }
      if (!agg.employee_name && r.employee_name) {
        agg.employee_name = r.employee_name;
      }
      agg.total_hours += hours;
      if (status === 'Approved') agg.approved_hours += hours;
      else if (status === 'Pending') agg.pending_hours += hours;
      else if (status === 'Rejected') agg.rejected_hours += hours;
    }

    // ─── 4b. Resolve projectcategory_code → project_info_id ──────────────
    // hrms_timesheet.projectcategory_code == project_info.sub_category
    const categoryCodes = [
      ...new Set([...byEmpProject.values()].map((r) => r.projectcategory_code)),
    ];

    const categoryToProjectInfoId = new Map();
    if (categoryCodes.length > 0) {
      const ccPlaceholders = categoryCodes.map(() => '?').join(',');
      try {
        const infoRows = await query(
          `SELECT project_info_id, sub_category
             FROM project_info
            WHERE sub_category IN (${ccPlaceholders})`,
          categoryCodes
        );
        for (const p of infoRows) {
          categoryToProjectInfoId.set(
            String(p.sub_category).trim(),
            p.project_info_id
          );
        }
      } catch (err) {
        console.warn(
          '⚠️ project_info lookup failed (allocatedHours/teamLead will be null):',
          err.message
        );
      }
    }

    // ─── 4c. Load per-employee allocated hours from effort_estimate ──────
    // Keyed by `${project_info_id}|${emp_id}` so multi-role members are summed.
    const allocByProjEmp = new Map();
    const projectInfoIds = [
      ...new Set([...categoryToProjectInfoId.values()].filter(Boolean)),
    ];
    if (projectInfoIds.length > 0) {
      const piPlaceholders = projectInfoIds.map(() => '?').join(',');
      try {
        const effRows = await query(
          `SELECT project_info_id, emp_id, SUM(total_hours) AS alloc_hours
             FROM effort_estimate
            WHERE project_info_id IN (${piPlaceholders})
            GROUP BY project_info_id, emp_id`,
          projectInfoIds
        );
        for (const e of effRows) {
          allocByProjEmp.set(
            `${e.project_info_id}|${String(e.emp_id).trim()}`,
            Number(e.alloc_hours) || 0
          );
        }
      } catch (err) {
        console.warn(
          '⚠️ effort_estimate lookup failed (allocatedHours will be null):',
          err.message
        );
      }
    }

    // ─── 4d. Load team lead per project_info ─────────────────────────────
    // Only need the tech_lead_emp_id; resolved to a name below via HRMS map.
    const infoByProjectInfoId = new Map();
    if (projectInfoIds.length > 0) {
      const piPlaceholders = projectInfoIds.map(() => '?').join(',');
      try {
        const piRows = await query(
          `SELECT project_info_id, tech_lead_emp_id
             FROM project_info
            WHERE project_info_id IN (${piPlaceholders})`,
          projectInfoIds
        );
        for (const p of piRows) {
          infoByProjectInfoId.set(p.project_info_id, p);
        }
      } catch (err) {
        console.warn(
          '⚠️ project_info tech_lead lookup failed (teamLead will be null):',
          err.message
        );
      }
    }

    // ─── 5. Fetch PMS Projects for customer_name ─────────────────────────
    let pmsProjects = [];
    try {
      const rawPms = await pmsGet(uatToken, '/api/pms/getAllProjects');
      pmsProjects = Array.isArray(rawPms?.projects)
        ? rawPms.projects
        : Array.isArray(rawPms?.data?.projects)
        ? rawPms.data.projects
        : [];
    } catch (err) {
      console.warn(
        '⚠️ PMS getAllProjects failed, customer_name will be null:',
        err.message
      );
    }

    // ─── 6. Merge and Format ─────────────────────────────────────────────
    const resources = [...byEmpProject.values()]
      .map((r) => {
        const code = r.projectcategory_code;
        const hrmsName = String(r.projectcategory_name || '').toLowerCase();

        const pmsProj = pmsProjects.find((p) => {
          if (!p.project_title) return false;
          const title = p.project_title.toLowerCase();
          if (title === hrmsName) return true;
          if (
            title.includes(code.toLowerCase()) ||
            hrmsName.includes(code.toLowerCase())
          )
            return true;
          const cleanTitle = title.replace(/[^a-z0-9]/g, ' ');
          const cleanHrms = hrmsName.replace(/[^a-z0-9]/g, ' ');
          if (
            cleanTitle.includes('work quantify') &&
            cleanHrms.includes('work quantify')
          )
            return true;
          return false;
        });

        const hrmsEmp = hrmsById.get(String(r.employee_id).trim()) || {};

        // ─── Per-employee allocated hours (from effort_estimate) ─────────
        const projectInfoId = categoryToProjectInfoId.get(
          String(code).trim()
        );
        const allocKey =
          projectInfoId != null
            ? `${projectInfoId}|${String(r.employee_id).trim()}`
            : null;
        const allocatedHours =
          allocKey != null && allocByProjEmp.has(allocKey)
            ? round2(allocByProjEmp.get(allocKey))
            : null;

        // ─── Team lead (per project_info) ────────────────────────────────
        const info =
          projectInfoId != null
            ? infoByProjectInfoId.get(projectInfoId)
            : null;
        const teamLeadId = info?.tech_lead_emp_id
          ? String(info.tech_lead_emp_id).trim()
          : null;
        const teamLeadName = teamLeadId
          ? hrmsById.get(teamLeadId)?.Employee_Name || teamLeadId
          : null;

        return {
          projectCode: code,
          projectName: r.projectcategory_name,
          customerName: pmsProj?.customer_name || null,
          Emp_id: r.employee_id,
          Emp_Name: hrmsEmp.Employee_Name || r.employee_name,

          // Hours breakdown
          allocatedHours,
          approvedHours: round2(r.approved_hours),
          pendingHours: round2(r.pending_hours),
          totalTimesheetHours: round2(r.total_hours),
          loggedHours: round2(r.total_hours), // backward-compat alias

          // Team lead
          teamLead: teamLeadName,

          parentCategory: r.parent_project_code,
        };
      })
      .sort((a, b) => {
        const cmpCat = String(a.projectCode).localeCompare(
          String(b.projectCode)
        );
        if (cmpCat !== 0) return cmpCat;
        return b.loggedHours - a.loggedHours;
      });

    // ─── 7. Response ─────────────────────────────────────────────────────
    return res.status(200).json({
      title: 'Resource breakdown',
      totalRecords: resources.length,
      resources,
    });
  } catch (err) {
    console.error('❌ getAppDevResourceBreakdown error:', err.message);
    return res.status(500).json({
      success: false,
      message: 'Failed to load resource breakdown',
      error: err.message,
    });
  }
};

const getEmployeeCategoryTimesheetDetails = async (req, res) => {
  try {
    const employeeId = String(
      req.params.employee_id || req.query.employee_id || ''
    ).trim();
    const projectCategoryCode = String(
      req.params.project_category_code || req.query.project_category_code || ''
    ).trim();

    if (!employeeId || !projectCategoryCode) {
      return res.status(400).json({
        success: false,
        message: 'employee_id and project_category_code are required',
      });
    }

    // ─── 0. Optional filters ─────────────────────────────────────────────
    const employeeNameFilter = String(req.query.employee_name || '').trim();
    const projectNameFilter  = String(req.query.project_name || '').trim();
    const categoryNameFilter = String(req.query.projectcategory_name || '').trim();
    const fromDateFilter     = String(req.query.from_date || '').trim();
    const toDateFilter       = String(req.query.to_date || '').trim();

    // ─── 1. Fetch HRMS employee (existence check only) ───────────────────
    const allEmployees = await fetchAllEmployeesFromHrms();

    const hrmsEmployee = allEmployees.find(
      (e) => String(e.Employee_ID || '').trim() === employeeId
    );

    if (!hrmsEmployee) {
      return res.status(404).json({
        success: false,
        message: `Employee ${employeeId} not found in HRMS`,
      });
    }

    if (employeeNameFilter) {
      const actualName = String(hrmsEmployee.Employee_Name || '').toLowerCase();
      if (!actualName.includes(employeeNameFilter.toLowerCase())) {
        return res.status(400).json({
          success: false,
          message: `employee_name filter "${employeeNameFilter}" does not match employee ${employeeId}`,
        });
      }
    }

    // ─── 1b. Employee-id → name map for approver resolution ──────────────
    const employeeNameById = new Map();
    for (const e of allEmployees) {
      const id = String(e.Employee_ID || '').trim();
      if (!id) continue;
      employeeNameById.set(id, e.Employee_Name || null);
    }

    // ─── 2. Pull timesheet rows (with optional filters) ──────────────────
    let sql = `
      SELECT *
        FROM hrms_timesheet
       WHERE employee_id = ?
         AND projectcategory_code = ?
    `;
    const params = [employeeId, projectCategoryCode];

    if (projectNameFilter) {
      sql += ` AND project_name LIKE ?`;
      params.push(`%${projectNameFilter}%`);
    }
    if (categoryNameFilter) {
      sql += ` AND projectcategory_name LIKE ?`;
      params.push(`%${categoryNameFilter}%`);
    }
    if (fromDateFilter) {
      sql += ` AND to_date >= ?`;
      params.push(fromDateFilter);
    }
    if (toDateFilter) {
      sql += ` AND from_date <= ?`;
      params.push(toDateFilter);
    }
    // Newest sync last per duplicate key
    sql += ` ORDER BY project_code, from_date, to_date, synced_at ASC, timesheet_id ASC`;

    const rawRows = await query(sql, params);

    // ─── 2b. DEDUPE: keep latest sync per logical timesheet entry ────────
    const dedupeKey = (r) =>
      [
        String(r.employee_id ?? '').trim(),
        String(r.project_code ?? '').trim(),
        String(r.projectcategory_code ?? '').trim(),
        String(r.from_date ?? '').slice(0, 10),
        String(r.to_date ?? '').slice(0, 10),
      ].join('|');

    const latestByKey = new Map();
    for (const r of rawRows) {
      const k = dedupeKey(r);
      const prev = latestByKey.get(k);
      if (!prev) {
        latestByKey.set(k, r);
        continue;
      }
      const prevSynced = prev.synced_at ? new Date(prev.synced_at).getTime() : 0;
      const currSynced = r.synced_at ? new Date(r.synced_at).getTime() : 0;
      if (currSynced > prevSynced) {
        latestByKey.set(k, r);
      } else if (currSynced === prevSynced) {
        const prevId = Number(prev.timesheet_id) || 0;
        const currId = Number(r.timesheet_id) || 0;
        if (currId > prevId) latestByKey.set(k, r);
      }
    }
    const rows = [...latestByKey.values()];

    const round2 = (n) => Math.round(n * 100) / 100;

    // ─── 3. Format helpers (DB → DD/MM/YYYY) ─────────────────────────────
    const toDDMMYYYY = (val) => {
      if (!val) return '';
      if (val instanceof Date && !isNaN(val)) {
        const d = String(val.getDate()).padStart(2, '0');
        const m = String(val.getMonth() + 1).padStart(2, '0');
        const y = val.getFullYear();
        return `${d}/${m}/${y}`;
      }
      const s = String(val).trim();
      if (/^\d{2}\/\d{2}\/\d{4}$/.test(s)) return s;
      const isoMatch = s.match(/^(\d{4})-(\d{2})-(\d{2})/);
      if (isoMatch) return `${isoMatch[3]}/${isoMatch[2]}/${isoMatch[1]}`;
      const d = new Date(s);
      if (!isNaN(d)) {
        const dd = String(d.getDate()).padStart(2, '0');
        const mm = String(d.getMonth() + 1).padStart(2, '0');
        return `${dd}/${mm}/${d.getFullYear()}`;
      }
      return s;
    };

    // ─── 4. Build raw entries in HRMS payload shape ───────────────────────
    const rawEntries = rows.map((r) => ({
      project_code: r.project_code || null,
      project_name: r.project_name || null,
      projectcategory_code: r.projectcategory_code || null,
      projectcategory_name: r.projectcategory_name || null,
      task_description: r.task_description || '',
      duration: r.duration || '',
      number_of_hours: r.number_of_hours != null ? String(r.number_of_hours) : '',
      'From Date': toDDMMYYYY(r.from_date),
      'To Date': toDDMMYYYY(r.to_date),
      approval_status: r.approval_status || '',
      approved_by: r.approved_by
        ? employeeNameById.get(String(r.approved_by).trim()) || r.approved_by
        : null,
      submitted_on: toDDMMYYYY(r.submitted_on),
      approved_on: toDDMMYYYY(r.approved_on),
      remarks: r.remarks || '',
    }));

    // ─── 5. Aggregate totals + per-project split ──────────────────────────
    const totals = {
      total_hours: 0,
      approved_hours: 0,
      pending_hours: 0,
      rejected_hours: 0,
      entries: 0,
      approved: 0,
      pending: 0,
      rejected: 0,
    };

    const byProject = new Map();
    let minFromDate = null;
    let maxToDate = null;
    let lastSubmittedOn = null;
    let lastApprovedOn = null;
    let lastApprovedBy = null;

    for (const r of rows) {
      const hours = Number(r.number_of_hours) || 0;
      const st = String(r.approval_status || '').trim();

      totals.total_hours += hours;
      totals.entries += 1;

      if (st === 'Approved') {
        totals.approved += 1;
        totals.approved_hours += hours;
      } else if (st === 'Pending') {
        totals.pending += 1;
        totals.pending_hours += hours;
      } else if (st === 'Rejected') {
        totals.rejected += 1;
        totals.rejected_hours += hours;
      }

      if (r.from_date && (!minFromDate || r.from_date < minFromDate)) {
        minFromDate = r.from_date;
      }
      if (r.to_date && (!maxToDate || r.to_date > maxToDate)) {
        maxToDate = r.to_date;
      }
      if (r.submitted_on && (!lastSubmittedOn || r.submitted_on > lastSubmittedOn)) {
        lastSubmittedOn = r.submitted_on;
      }
      if (r.approved_on && (!lastApprovedOn || r.approved_on > lastApprovedOn)) {
        lastApprovedOn = r.approved_on;
        lastApprovedBy = r.approved_by
          ? employeeNameById.get(String(r.approved_by).trim()) || r.approved_by
          : null;
      }

      const key = r.project_code || 'NA';
      if (!byProject.has(key)) {
        byProject.set(key, {
          project_code: r.project_code || null,
          project_name: r.project_name || null,
          total_hours: 0,
          approved_hours: 0,
          pending_hours: 0,
          rejected_hours: 0,
          entries: 0,
          approved: 0,
          pending: 0,
          rejected: 0,
        });
      }
      const p = byProject.get(key);
      p.total_hours += hours;
      p.entries += 1;
      if (st === 'Approved') {
        p.approved += 1;
        p.approved_hours += hours;
      } else if (st === 'Pending') {
        p.pending += 1;
        p.pending_hours += hours;
      } else if (st === 'Rejected') {
        p.rejected += 1;
        p.rejected_hours += hours;
      }
    }

    const projects = Array.from(byProject.values())
      .map((p) => ({
        ...p,
        total_hours: round2(p.total_hours),
        approved_hours: round2(p.approved_hours),
        pending_hours: round2(p.pending_hours),
        rejected_hours: round2(p.rejected_hours),
      }))
      .sort((a, b) => b.total_hours - a.total_hours);

    totals.total_hours = round2(totals.total_hours);
    totals.approved_hours = round2(totals.approved_hours);
    totals.pending_hours = round2(totals.pending_hours);
    totals.rejected_hours = round2(totals.rejected_hours);

    const overallStatus =
      totals.entries === 0
        ? 'NoEntries'
        : totals.pending > 0
        ? 'Pending'
        : totals.rejected > 0
        ? 'Rejected'
        : totals.approved === totals.entries
        ? 'Approved'
        : 'Mixed';

    // ─── 6. Response ──────────────────────────────────────────────────────
    return res.status(200).json({
      success: true,
      filter: {
        employee_id: employeeId,
        project_category_code: projectCategoryCode,
        applied: {
          employee_name: employeeNameFilter || null,
          project_name: projectNameFilter || null,
          projectcategory_name: categoryNameFilter || null,
          from_date: fromDateFilter || null,
          to_date: toDateFilter || null,
        },
      },
      data: [
        {
          EmployeeInformation: {
            employee_id: hrmsEmployee.Employee_ID || null,
            employee_name: hrmsEmployee.Employee_Name || null,
            designation: hrmsEmployee.Employee_Designation || null,
            department: hrmsEmployee.Name_of_Department || null,
            employee_email: hrmsEmployee.Employee_Official_Email_ID || null,
            employee_phone: hrmsEmployee.Employee_Phone || null,
            reporting_manager: hrmsEmployee.Reporting_Manager_Name || null,
            employment_type: hrmsEmployee.Employment_Type || null,
            doj: hrmsEmployee.DOJ || null,
          },
          ProjectDetails: rawEntries,
          Summary: {
            project_category_code: projectCategoryCode,
            project_category_name:
              rows.length > 0 ? rows[0].projectcategory_name || null : null,
            total_hours: totals.total_hours,
            approved_hours: totals.approved_hours,
            pending_hours: totals.pending_hours,
            rejected_hours: totals.rejected_hours,
            entries: totals.entries,
            approved: totals.approved,
            pending: totals.pending,
            rejected: totals.rejected,
            from_date: toDDMMYYYY(minFromDate),
            to_date: toDDMMYYYY(maxToDate),
            last_submitted_on: toDDMMYYYY(lastSubmittedOn),
            last_approved_on: toDDMMYYYY(lastApprovedOn),
            last_approved_by: lastApprovedBy,
            overall_status: overallStatus,
            projects: projects,
          },
        },
      ],
    });
  } catch (err) {
    console.error('❌ getEmployeeCategoryTimesheetDetails error:', err.message);
    return res.status(500).json({
      success: false,
      message: 'Failed to load employee timesheet details for project category',
      error: err.message,
    });
  }
};
// ─────────────────────────────────────────────────────────────────────────────
// GET /api/hrms/timesheets-missing-weeks
//
// One row per HRMS employee that has at least one row in hrms_timesheet:
//   - from_date = Monday of the first missing week
//   - to_date   = Sunday of the last missing (fully-elapsed) week
//   - status    = "not submitted" or "All submitted"
//
// Employees with ZERO rows in hrms_timesheet are excluded (they have no
// submission anchor, so no missing-week range can be derived for them).
// The current in-progress week (Monday→Sunday containing today) is excluded.
// ─────────────────────────────────────────────────────────────────────────────
const getMissingTimesheetWeeks = async (req, res) => {
  try {
    // ─── 1. Fetch Application Development employees ──────────────────────
    const allEmployees = await fetchAllEmployeesFromHrms();

    const employees = allEmployees
      .filter(isAppDevEmployee)
      .map((e) => ({
        employee_id: String(e.Employee_ID || '').trim(),
        employee_name: e.Employee_Name || null,
        designation: e.Employee_Designation || null,
      }))
      .filter((e) => e.employee_id);

    // ─── 2. Date helpers (local-midnight safe) ───────────────────────────
    function formatYMD(d) {
      const y = d.getFullYear();
      const m = String(d.getMonth() + 1).padStart(2, '0');
      const day = String(d.getDate()).padStart(2, '0');
      return `${y}-${m}-${day}`;
    }

    function toDateOnly(v) {
      if (!v) return null;
      if (v instanceof Date && !isNaN(v)) {
        return new Date(v.getFullYear(), v.getMonth(), v.getDate());
      }
      const s = String(v).trim().slice(0, 10);
      const m = s.match(/^(\d{4})-(\d{2})-(\d{2})$/);
      if (!m) return null;
      return new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
    }

    function mondayOf(d) {
      const dd = new Date(d.getFullYear(), d.getMonth(), d.getDate());
      const dow = dd.getDay(); // 0=Sun, 1=Mon, ..., 6=Sat
      const diff = dow === 0 ? -6 : 1 - dow;
      dd.setDate(dd.getDate() + diff);
      return dd;
    }

    function addDays(d, n) {
      const dd = new Date(d.getFullYear(), d.getMonth(), d.getDate());
      dd.setDate(dd.getDate() + n);
      return dd;
    }

    function sundayOfMonday(m) {
      return addDays(m, 6);
    }

    // ─── 3. Current / last-completed week boundaries ─────────────────────
    const today = new Date();
    const todayMidnight = new Date(
      today.getFullYear(),
      today.getMonth(),
      today.getDate()
    );
    const currentMonday = mondayOf(todayMidnight);
    const currentSunday = sundayOfMonday(currentMonday);
    const lastCompletedMonday = addDays(currentMonday, -7);

    if (employees.length === 0) {
      return res.status(200).json({
        success: true,
        designation: APP_DEV_DESIGNATION,
        today: formatYMD(todayMidnight),
        cycle: { week_start: formatYMD(currentMonday), week_end: formatYMD(currentSunday) },
        totalRecords: 0,
        missing: [],
      });
    }

    // ─── 4. Load rows, dedupe by latest synced_at ────────────────────────
    const empIds = employees.map((e) => e.employee_id);
    const placeholders = empIds.map(() => '?').join(',');

    const rawRows = await query(
      `SELECT employee_id, from_date, to_date, approval_status, synced_at, timesheet_id
         FROM hrms_timesheet
        WHERE employee_id IN (${placeholders})
          AND from_date IS NOT NULL
          AND to_date IS NOT NULL
        ORDER BY employee_id, from_date, to_date, synced_at ASC, timesheet_id ASC`,
      empIds
    );

    const weekKey = (r) =>
      [
        String(r.employee_id ?? '').trim(),
        String(r.from_date ?? '').slice(0, 10),
        String(r.to_date ?? '').slice(0, 10),
      ].join('|');

    const latestWeekByKey = new Map();
    for (const r of rawRows) {
      const k = weekKey(r);
      const prev = latestWeekByKey.get(k);
      if (!prev) {
        latestWeekByKey.set(k, r);
        continue;
      }
      const prevSynced = prev.synced_at ? new Date(prev.synced_at).getTime() : 0;
      const currSynced = r.synced_at ? new Date(r.synced_at).getTime() : 0;
      if (currSynced > prevSynced) {
        latestWeekByKey.set(k, r);
      } else if (currSynced === prevSynced) {
        const prevId = Number(prev.timesheet_id) || 0;
        const currId = Number(r.timesheet_id) || 0;
        if (currId > prevId) latestWeekByKey.set(k, r);
      }
    }

    // Per-employee: set of submitted week-start dates + last to_date
    const submittedFromDatesByEmp = new Map();
    const lastSubmittedToDateByEmp = new Map();

    for (const r of latestWeekByKey.values()) {
      const empId = String(r.employee_id).trim();
      const fromD = toDateOnly(r.from_date);
      const toD = toDateOnly(r.to_date);
      if (!fromD || !toD) continue;

      if (!submittedFromDatesByEmp.has(empId)) {
        submittedFromDatesByEmp.set(empId, new Set());
      }
      submittedFromDatesByEmp.get(empId).add(formatYMD(fromD));

      const prevMax = lastSubmittedToDateByEmp.get(empId);
      if (!prevMax || toD > prevMax) {
        lastSubmittedToDateByEmp.set(empId, toD);
      }
    }

    // ─── 5. Build ONE row per employee ───────────────────────────────────
    const missing = [];

    for (const emp of employees) {
      const empId = emp.employee_id;
      const submitted = submittedFromDatesByEmp.get(empId) || new Set();
      const lastTo = lastSubmittedToDateByEmp.get(empId) || null;

      // ── FIX: employee has ZERO rows in hrms_timesheet ──
      // No submission anchor exists, so do NOT derive a missing range from
      // other employees' dates. Skip entirely (or push 'All submitted').
      if (!lastTo) {
        // If you want zero-row employees listed as "All submitted" instead
        // of excluded, uncomment the block below and delete `continue;`.
        //
        // missing.push({
        //   employee_id: empId,
        //   employee_name: emp.employee_name,
        //   from_date: '',
        //   to_date: '',
        //   status: 'All submitted',
        // });
        continue;
      }

      // Walk Mondays starting the week after the employee's last submission,
      // through the last fully-elapsed Monday. Track first/last missing week.
      const startMonday = mondayOf(addDays(lastTo, 1));

      let firstMissingMonday = null;
      let lastMissingMonday = null;

      for (
        let monday = startMonday;
        monday <= lastCompletedMonday;
        monday = addDays(monday, 7)
      ) {
        const fromStr = formatYMD(monday);
        if (submitted.has(fromStr)) continue;

        if (!firstMissingMonday) firstMissingMonday = new Date(monday);
        lastMissingMonday = new Date(monday);
      }

      if (!firstMissingMonday) {
        // No gaps → all weeks up to last completed are submitted
        missing.push({
          employee_id: empId,
          employee_name: emp.employee_name,
          from_date: '',
          to_date: '',
          status: 'All submitted',
        });
      } else {
        // First missing Monday → Sunday of last missing Monday
        missing.push({
          employee_id: empId,
          employee_name: emp.employee_name,
          from_date: formatYMD(firstMissingMonday),
          to_date: formatYMD(sundayOfMonday(lastMissingMonday)),
          status: 'not submitted',
        });
      }
    }

    // Sort: not-submitted first, then by employee_id
    missing.sort((a, b) => {
      const sa = a.status === 'not submitted' ? 0 : 1;
      const sb = b.status === 'not submitted' ? 0 : 1;
      if (sa !== sb) return sa - sb;
      return String(a.employee_id).localeCompare(String(b.employee_id));
    });

    // ─── 6. Response ─────────────────────────────────────────────────────
    return res.status(200).json({
      success: true,
      designation: APP_DEV_DESIGNATION,
      today: formatYMD(todayMidnight),
      cycle: {
        week_start: formatYMD(currentMonday),
        week_end: formatYMD(currentSunday),
      },
      totalRecords: missing.length,
      missing,
    });
  } catch (err) {
    console.error('❌ getMissingTimesheetWeeks error:', err.message);
    return res.status(500).json({
      success: false,
      message: 'Failed to load missing timesheet weeks',
      error: err.message,
    });
  }
};

module.exports = {
  syncHrmsTimesheets,
  getHrmsTimesheets,
  getCategoryTimesheetsGroupedByEmployee,
  fetchCategoryTimesheetsGroupedByEmployee,
  getAllCategoriesTimesheetsReport,
   getAppDevDesignationTimesheetsReport,
    getProjectWiseSummary,
    getResourceBreakdown,
    getEmployeeCategoryTimesheetDetails,
    getMissingTimesheetWeeks,
};
