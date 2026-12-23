const { query } = require("../config/db");
const { getUatToken } = require("../../helpers/pmsTokenStore");
const {
  pmsGet,
  extractProjects,
  extractProjectDetails,
  normalizePMSError,
} = require("../../helpers/pmsHelper");
const { getEmployeeNameMapFromHRMS } = require("./hrms.controller");
const {
  MAIN_STATUS,
  SUB_STATUS,
  HEALTH_BUCKETS,
  normalizeTaskStatus,
  classifyPmsProject,
  healthBucketKey,
} = require("../../helpers/projectHealth");
const {
  buildPmsLookupsByTitle,
  resolveCurrentPmsProject,
} = require("../../helpers/pmsVersioning");

const HOURS_PER_DAY = 8; // adjust if the org uses a different value

const emptyCards = () => ({
  all_projects: 0,
  in_progress: { total: 0, on_time: 0, delayed: 0 },
  on_hold: { total: 0 },
  completed: { total: 0, on_time: 0, delayed: 0 },
});

const toBuckets = (counts, totalProjects) =>
  HEALTH_BUCKETS.map((b) => ({
    ...b,
    count: counts[b.key] || 0,
    percentage:
      totalProjects === 0
        ? 0
        : Math.round(((counts[b.key] || 0) / totalProjects) * 100),
  }));

function addToCards(cards, classification) {
  if (!classification) return;
  const subKey =
    classification.subStatus === SUB_STATUS.DELAYED ? "delayed" : "on_time";
  if (classification.status === MAIN_STATUS.ON_HOLD) {
    cards.on_hold.total += 1;
  } else if (classification.status === MAIN_STATUS.COMPLETED) {
    cards.completed.total += 1;
    cards.completed[subKey] += 1;
  } else {
    cards.in_progress.total += 1;
    cards.in_progress[subKey] += 1;
  }
}

// GET /api/import-project/dashboard/overview — cards, health overview, distribution and delivery table
const getDashboardOverview = async (req, res, next) => {
  try {
    const localRows = await query(
      `SELECT project_info_id, project_id, project_code, project_title
         FROM project_info
        ORDER BY project_info_id DESC`,
    );

    if (localRows.length === 0) {
      const buckets = toBuckets({}, 0);
      return res.status(200).json({
        cards: emptyCards(),
        health_overview: { total_projects: 0, buckets },
        status_distribution: { total_projects: 0, buckets },
        delivery_performance: [],
      });
    }

    const uatToken = getUatToken(req.user?.emp_id);
    if (!uatToken) {
      return res.status(401).json({
        message:
          "PMS session not found or expired. Please log in again to refresh your PMS access.",
      });
    }

    let pmsProjects = [];
    try {
      const data = await pmsGet(uatToken, "/api/pms/getAllProjects");
      pmsProjects = extractProjects(data);
    } catch (pmsErr) {
      console.error(
        "Error fetching PMS projects for dashboard:",
        pmsErr.message,
      );
    }

    const pmsByProjectId = new Map(
      pmsProjects.map((p) => [String(p.project_id || p.id), p]),
    );

    if (pmsProjects.length) {
      const pmsByTitle = buildPmsLookupsByTitle(pmsProjects);
      await Promise.all(
        localRows.map((row) =>
          resolveCurrentPmsProject(row, pmsByProjectId, pmsByTitle),
        ),
      );
    }

    const unitRows = await query(
      `SELECT project_info_id, SUM(unit) AS total_units
         FROM task_info
        WHERE unit IS NOT NULL
        GROUP BY project_info_id`,
    );
    const unitsByProjectInfoId = new Map(
      unitRows.map((r) => [r.project_info_id, Number(r.total_units) || 0]),
    );

    // Per-project PMS tasks, used only for completion %
    const detailResults = await Promise.allSettled(
      localRows.map((row) =>
        pmsGet(uatToken, "/api/pms/getProjectDetails", {
          projectId: row.project_id,
        }),
      ),
    );

    const cards = emptyCards();
    cards.all_projects = localRows.length;
    const bucketCounts = {};

    const deliveryPerformance = localRows.map((row, index) => {
      const pmsProject = pmsByProjectId.get(String(row.project_id));
      const detailResult = detailResults[index];
      const detail =
        detailResult.status === "fulfilled" ? detailResult.value || {} : {};
      const safeTasks = detail.tasksDetails || detail.data?.tasksDetails || [];

      const classification = classifyPmsProject(pmsProject);
      const bucketKey = healthBucketKey(classification);
      if (bucketKey)
        bucketCounts[bucketKey] = (bucketCounts[bucketKey] || 0) + 1;
      addToCards(cards, classification);

      const completedTasks = safeTasks.filter(
        (t) => normalizeTaskStatus(t.status) === "completed",
      ).length;
      const completionPercentage =
        safeTasks.length === 0
          ? 0
          : Math.round((completedTasks / safeTasks.length) * 100);

      return {
        project_info_id: row.project_info_id,
        project_id: row.project_id,
        project_title: pmsProject?.project_title || pmsProject?.title || null,
        project_code: row.project_code,
        units: unitsByProjectInfoId.get(row.project_info_id) || 0,
        task_count: safeTasks.length,
        completion_percentage: completionPercentage,
        risk: null,
        status: classification?.status || null,
        sub_status: classification?.subStatus || null,
      };
    });

    const totalProjects = localRows.length;
    const buckets = toBuckets(bucketCounts, totalProjects);

    return res.status(200).json({
      cards,
      health_overview: { total_projects: totalProjects, buckets },
      status_distribution: { total_projects: totalProjects, buckets },
      delivery_performance: deliveryPerformance,
    });
  } catch (err) {
    return next(err);
  }
};

// GET /api/import-project/dashboard/all-employees — Employee Utilization table
const getAllEmployeesUtilization = async (req, res) => {
  try {
    const includePms = String(req.query.include_pms).toLowerCase() === "true";
    const filterEmpId = req.query.emp_id || null;

    const employees = await query(
      `SELECT a.emp_id
       FROM (
         SELECT DISTINCT emp_id FROM task_info WHERE emp_id IS NOT NULL
         UNION
         SELECT emp_id FROM effort_estimate WHERE emp_id IS NOT NULL
       ) AS a
       ${filterEmpId ? "WHERE a.emp_id = ?" : ""}
       ORDER BY a.emp_id`,
      filterEmpId ? [filterEmpId] : [],
    );
    // Names resolved from HRMS, not master.emp
    const empNameMap = await getEmployeeNameMapFromHRMS();

    if (employees.length === 0) {
      return res
        .status(200)
        .json({ success: true, total_employees: 0, employees: [] });
    }

    const empIds = employees.map((e) => e.emp_id);
    const placeholders = empIds.map(() => "?").join(",");

    const rows = await query(
      `SELECT
         ti.emp_id                                        AS emp_id,
         pi.project_info_id                               AS project_info_id,
         pi.project_id                                    AS pms_project_id,
         pi.project_code                                  AS project_code,
         pi.project_title                                 AS stored_title,
         pi.sub_category                                  AS project_category_code,
         COALESCE(ta.assigned_task_count, 0)              AS assigned_task_count,
         COALESCE(ta.assigned_units,      0)              AS assigned_units,
         COALESCE(ef.assigned_days,       0)              AS assigned_days,
         COALESCE(hr.logged_hours,        0)              AS logged_hours,
         -- Role: an employee can be tagged under MORE THAN ONE role on the same project (e.g.
         -- both "BE Dev" and "FE Dev" across different tasks/effort rows) — every distinct role
         -- from BOTH task_info and effort_estimate is collected here (comma-separated), not just
         -- one. Previously this used MAX(role), which silently kept only one role per project and
         -- dropped the rest. Merged into a de-duplicated list in JS below.
         ta.role                                           AS task_roles,
         ef.role                                           AS effort_roles
       FROM (
         SELECT emp_id, project_info_id FROM task_info
         UNION
         SELECT emp_id, project_info_id FROM effort_estimate
       ) ti
       JOIN project_info pi ON pi.project_info_id = ti.project_info_id
       LEFT JOIN (
         SELECT emp_id, project_info_id,
                COUNT(DISTINCT task_id) AS assigned_task_count,
                SUM(unit)               AS assigned_units,
                GROUP_CONCAT(DISTINCT role ORDER BY role SEPARATOR ',') AS role
           FROM task_info
          GROUP BY emp_id, project_info_id
       ) ta ON ta.emp_id = ti.emp_id AND ta.project_info_id = ti.project_info_id
       LEFT JOIN (
         SELECT emp_id, project_info_id,
                SUM(effort_days + buffer_days) AS assigned_days,
                GROUP_CONCAT(DISTINCT role ORDER BY role SEPARATOR ',') AS role
           FROM effort_estimate
          GROUP BY emp_id, project_info_id
       ) ef ON ef.emp_id = ti.emp_id AND ef.project_info_id = ti.project_info_id
       LEFT JOIN (
         SELECT employee_id, projectcategory_code,
                SUM(number_of_hours) AS logged_hours
           FROM hrms_timesheet
          GROUP BY employee_id, projectcategory_code
       ) hr ON hr.employee_id = ti.emp_id AND hr.projectcategory_code = pi.sub_category
       WHERE ti.emp_id IN (${placeholders})
       ORDER BY ti.emp_id, pi.project_info_id`,
      empIds,
    );

    // Live project titles from PMS (one call, best-effort)
    const pmsTitleById = new Map();
    const correctedProjectIdByInfoId = new Map();
    const titleToken = getUatToken(req.user?.emp_id);
    if (titleToken) {
      try {
        const pmsProjects = extractProjects(
          await pmsGet(titleToken, "/api/pms/getAllProjects"),
        );
        pmsProjects.forEach((p) =>
          pmsTitleById.set(
            String(p.project_id || p.id),
            p.project_title || p.title || null,
          ),
        );

        const pmsByProjectId = new Map(
          pmsProjects.map((p) => [String(p.project_id || p.id), p]),
        );
        const pmsByTitle = buildPmsLookupsByTitle(pmsProjects);

        const seenProjectInfoIds = new Set();
        const uniqueProjectRows = [];
        for (const r of rows) {
          if (seenProjectInfoIds.has(r.project_info_id)) continue;
          seenProjectInfoIds.add(r.project_info_id);
          uniqueProjectRows.push({
            project_info_id: r.project_info_id,
            project_id: r.pms_project_id,
            project_title: r.stored_title,
          });
        }

        await Promise.all(
          uniqueProjectRows.map(async (row) => {
            const resolved = await resolveCurrentPmsProject(
              row,
              pmsByProjectId,
              pmsByTitle,
            );
            correctedProjectIdByInfoId.set(row.project_info_id, row.project_id);
            if (resolved) {
              pmsTitleById.set(
                String(row.project_id),
                resolved.project_title || resolved.title || null,
              );
            }
          }),
        );
      } catch (pmsErr) {
        console.error(
          "Employee utilization: PMS titles failed:",
          pmsErr.message,
        );
      }
    }

    const byEmployee = new Map();

    for (const r of rows) {
      if (!byEmployee.has(r.emp_id)) {
        byEmployee.set(r.emp_id, {
          emp_id: r.emp_id,
          emp_name: empNameMap.get(String(r.emp_id)) || null,
          total_projects: 0,
          total_assigned_days: 0,
          total_assigned_hours: 0,
          total_logged_hours: 0,
          projects: [],
        });
      }

      const emp = byEmployee.get(r.emp_id);
      const assignedDays = Number(r.assigned_days) || 0;
      const assignedHours = assignedDays * HOURS_PER_DAY;
      const loggedHours = Number(r.logged_hours) || 0;

      // Merge task_info's roles and effort_estimate's roles into one de-duplicated list
      const mergedRoles = [
        ...new Set(
          [r.task_roles, r.effort_roles]
            .filter(Boolean)
            .flatMap((s) => s.split(","))
            .map((s) => s.trim())
            .filter(Boolean),
        ),
      ];

      // Corrected id, if this project's version had gone stale (resolved once above, per project_info_id)
      const correctedPmsProjectId =
        correctedProjectIdByInfoId.get(r.project_info_id) || r.pms_project_id;

      emp.projects.push({
        project_info_id: r.project_info_id,
        pms_project_id: correctedPmsProjectId,
        project_code: r.project_code,
        project_title:
          pmsTitleById.get(String(correctedPmsProjectId)) ||
          r.stored_title ||
          null,
        project_category_code: r.project_category_code,

        // First role, for callers reading a single `role`
        role: mergedRoles[0] || null,
        roles: mergedRoles,
        assigned_task_count: Number(r.assigned_task_count) || 0,
        assigned_units: Number(r.assigned_units) || 0,
        assigned_days: assignedDays,
        assigned_hours: assignedHours,
        logged_hours: loggedHours,
      });

      emp.total_projects += 1;
      emp.total_assigned_days += assignedDays;
      emp.total_assigned_hours += assignedHours;
      emp.total_logged_hours += loggedHours;
    }

    // Optional PMS enrichment — per-project task dates/status for this employee's own tasks.
    if (includePms) {
      const uatToken = getUatToken(req.user?.emp_id);
      if (!uatToken) {
        return res.status(401).json({
          success: false,
          message:
            "PMS session not found or expired. Please log in again to refresh your PMS access.",
        });
      }

      for (const emp of byEmployee.values()) {
        for (const proj of emp.projects) {
          try {
            const raw = await pmsGet(uatToken, "/api/pms/getProjectDetails", {
              projectId: proj.pms_project_id,
            });
            const { tasks } = extractProjectDetails(raw);
            const myTasks = tasks.filter(
              (t) => String(t.emp_id).trim() === String(emp.emp_id).trim(),
            );

            proj.completed_tasks = myTasks.filter(
              (t) => t.status === "COMPLETED",
            ).length;
            proj.in_progress_tasks = myTasks.filter(
              (t) => t.status === "STARTED",
            ).length;
            proj.pending_tasks = myTasks.filter(
              (t) => t.status === "YET_TO_START",
            ).length;
          } catch (err) {
            console.warn(
              `⚠️ PMS fetch failed for project ${proj.pms_project_id}:`,
              err.message,
            );
            proj.completed_tasks = null;
            proj.in_progress_tasks = null;
            proj.pending_tasks = null;
          }
        }
      }
    }

    const employees_out = [...byEmployee.values()].map((e) => ({
      ...e,
      total_assigned_days: Math.round(e.total_assigned_days * 100) / 100,
      total_assigned_hours: Math.round(e.total_assigned_hours * 100) / 100,
      total_logged_hours: Math.round(e.total_logged_hours * 100) / 100,
    }));

    return res.status(200).json({
      success: true,
      total_employees: employees_out.length,
      employees: employees_out,
    });
  } catch (err) {
    console.error("❌ getAllEmployeesUtilization error:", err.message);
    const { status, body } = normalizePMSError(err);
    return res.status(status).json(body);
  }
};

// GET /api/import-project/dashboard/employee/:emp_id — one employee's per-project drill-down
const getEmployeeUtilization = async (req, res) => {
  try {
    const empId = req.params.emp_id || req.query.emp_id;
    if (!empId) {
      return res
        .status(400)
        .json({ success: false, message: "emp_id is required" });
    }

    const uatToken = getUatToken(req.user?.emp_id);
    if (!uatToken) {
      return res.status(401).json({
        success: false,
        message:
          "PMS session not found or expired. Please log in again to refresh your PMS access.",
      });
    }

    const rows = await query(
      `SELECT
         pi.project_info_id,
         pi.project_id            AS pms_project_id,
         pi.project_code,
         pi.project_title         AS stored_title,
         pi.sub_category,

         COALESCE(t.assigned_task_count, 0) AS assigned_task_count,
         COALESCE(t.assigned_units,      0) AS assigned_units,
         COALESCE(e.assigned_days,       0) AS assigned_days,
         COALESCE(h.logged_hours,        0) AS logged_hours,
         -- Role: an employee can genuinely be tagged under MORE THAN ONE role on the same
         -- project (e.g. both "BE Dev" and "FE Dev") — every distinct role from BOTH task_info
         -- and effort_estimate is collected here (comma-separated), not collapsed to one via
         -- MAX(role) like before (which silently dropped every role but the alphabetically last).
         -- Merged into a de-duplicated list in JS below.
         t.role AS task_roles,
         e.role AS effort_roles
       FROM project_info pi
       LEFT JOIN (
         SELECT project_info_id,
                COUNT(DISTINCT task_id) AS assigned_task_count,
                SUM(unit)               AS assigned_units,
                GROUP_CONCAT(DISTINCT role ORDER BY role SEPARATOR ',') AS role
           FROM task_info
          WHERE emp_id = ?
          GROUP BY project_info_id
       ) t ON t.project_info_id = pi.project_info_id
       LEFT JOIN (
         SELECT project_info_id,
                SUM(effort_days + buffer_days) AS assigned_days,
                GROUP_CONCAT(DISTINCT role ORDER BY role SEPARATOR ',') AS role
           FROM effort_estimate
          WHERE emp_id = ?
          GROUP BY project_info_id
       ) e ON e.project_info_id = pi.project_info_id
       LEFT JOIN (
         SELECT projectcategory_code, SUM(number_of_hours) AS logged_hours
           FROM hrms_timesheet
          WHERE employee_id = ?
          GROUP BY projectcategory_code
       ) h ON h.projectcategory_code = pi.sub_category
       WHERE t.project_info_id IS NOT NULL OR e.project_info_id IS NOT NULL
       ORDER BY pi.project_info_id`,
      [empId, empId, empId],
    );

    if (rows.length === 0) {
      return res.status(200).json({
        success: true,
        emp_id: empId,
        total_projects: 0,
        totals: {
          total_assigned_days: 0,
          total_assigned_hours: 0,
          total_logged_hours: 0,
        },
        projects: [],
      });
    }

    try {
      const pmsProjects = extractProjects(
        await pmsGet(uatToken, "/api/pms/getAllProjects"),
      );
      const pmsByProjectId = new Map(
        pmsProjects.map((proj) => [String(proj.project_id || proj.id), proj]),
      );
      const pmsByTitle = buildPmsLookupsByTitle(pmsProjects);
      await Promise.all(
        rows.map(async (p) => {
          const row = {
            project_info_id: p.project_info_id,
            project_id: p.pms_project_id,
            project_title: p.stored_title,
          };
          await resolveCurrentPmsProject(row, pmsByProjectId, pmsByTitle);
          p.pms_project_id = row.project_id; // feeds the fan-out below
        }),
      );
    } catch (pmsErr) {
      console.error(
        "Employee utilization drill-down: PMS version check failed:",
        pmsErr.message,
      );
      // Falls through using each row's stored project_id, same as before this fix.
    }

    const enriched = await Promise.all(
      rows.map(async (p) => {
        let tasks = [];
        let liveTitle = null;
        try {
          const raw = await pmsGet(uatToken, "/api/pms/getProjectDetails", {
            projectId: p.pms_project_id,
          });
          ({ tasks } = extractProjectDetails(raw));
          const details = raw?.projectDetails || raw?.data?.projectDetails;
          liveTitle = details?.project_title || details?.title || null;
        } catch (err) {
          console.warn(
            `⚠️ PMS fetch failed for project ${p.pms_project_id}:`,
            err.message,
          );
        }

        const myTasks = tasks.filter(
          (t) => String(t.emp_id).trim() === String(empId).trim(),
        );
        const completed = myTasks.filter((t) => t.status === "COMPLETED");
        const inProgress = myTasks.filter((t) => t.status === "STARTED");
        const pending = myTasks.filter((t) => t.status === "YET_TO_START");

        const plannedStarts = myTasks
          .map((t) => t.planned_start_date)
          .filter(Boolean)
          .sort();
        const plannedEnds = myTasks
          .map((t) => t.planned_end_date)
          .filter(Boolean)
          .sort();

        // Merge task_info's roles and effort_estimate's roles into one de-duplicated list
        const mergedRoles = [
          ...new Set(
            [p.task_roles, p.effort_roles]
              .filter(Boolean)
              .flatMap((s) => s.split(","))
              .map((s) => s.trim())
              .filter(Boolean),
          ),
        ];

        return {
          project_info_id: p.project_info_id,
          pms_project_id: p.pms_project_id,
          project_code: p.project_code,
          // Live PMS title, falling back to the title stored at import time
          project_title: liveTitle || p.stored_title || null,
          project_category_code: p.sub_category,

          // First role, for callers reading a single `role`
          role: mergedRoles[0] || null,
          roles: mergedRoles,
          assigned_task_count: Number(p.assigned_task_count) || 0,
          assigned_units: Number(p.assigned_units) || 0,
          completed_tasks: completed.length,
          in_progress_tasks: inProgress.length,
          pending_tasks: pending.length,
          total_tasks_in_project: myTasks.length,
          task_planned_start_date: plannedStarts[0] || null,
          task_planned_end_date: plannedEnds[plannedEnds.length - 1] || null,
          assigned_days: Number(p.assigned_days) || 0,
          assigned_hours: (Number(p.assigned_days) || 0) * HOURS_PER_DAY,
          logged_hours: Number(p.logged_hours) || 0,
        };
      }),
    );

    const totals = enriched.reduce(
      (acc, p) => ({
        total_assigned_days: acc.total_assigned_days + p.assigned_days,
        total_assigned_hours: acc.total_assigned_hours + p.assigned_hours,
        total_logged_hours: acc.total_logged_hours + p.logged_hours,
      }),
      {
        total_assigned_days: 0,
        total_assigned_hours: 0,
        total_logged_hours: 0,
      },
    );

    return res.status(200).json({
      success: true,
      emp_id: empId,
      total_projects: enriched.length,
      totals,
      projects: enriched,
    });
  } catch (err) {
    console.error("❌ getEmployeeUtilization error:", err.message);
    const { status, body } = normalizePMSError(err);
    return res.status(status).json(body);
  }
};

module.exports = {
  getDashboardOverview,
  getAllEmployeesUtilization,
  getEmployeeUtilization,
};
