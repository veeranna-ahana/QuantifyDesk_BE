const { query, quantifyPool } = require("../config/db");
const { getUatToken } = require("../../helpers/pmsTokenStore");
const {
  pmsGet,
  extractProjects,
  normalizePMSError,
} = require("../../helpers/pmsHelper");
const {
  PROJECT_TYPES,
  DEFAULT_PROJECT_TYPE,
} = require("../constants/projectTypes");
const { HRS_PER_DAY } = require("../constants/effort");
const {
  fetchCategoryTimesheetsGroupedByEmployee,
} = require("./projectTimesheet.controller");
const {
  getActiveEmployeesFromHRMS,
  getEmployeeNameMapFromHRMS,
} = require("./hrms.controller");
const {
  classifyPmsProject,
  pendingTaskHours,
  hoursHealth,
  memberTaskStatus,
} = require("../../helpers/projectHealth");
const {
  buildPmsLookupsByTitle,
  resolveCurrentPmsProject,
} = require("../../helpers/pmsVersioning");

// PMS statuses a project can be imported/synced from
const IMPORTABLE_PMS_STATUSES = ["APPROVED", "COMPLETED", "ON_HOLD"];

// Maps PMS's own task status values straight to our three buckets
function normalizeTaskStatus(rawStatus) {
  const status = String(rawStatus || "").toUpperCase();

  if (status === "COMPLETED") {
    return "completed";
  }
  if (status === "STARTED") {
    return "in_progress";
  }
  // Covers "YET_TO_START" and anything else PMS might send that isn't one of the two above
  return "not_started";
}

// Task Info summary counts and per-milestone completion %, computed from PMS milestones/tasks
function computeTaskStats(milestoneDetails, tasksDetails) {
  const tasksByMilestoneId = new Map();

  for (const task of tasksDetails) {
    const milestoneId = String(task.project_milestone_id ?? "");
    if (!tasksByMilestoneId.has(milestoneId)) {
      tasksByMilestoneId.set(milestoneId, []);
    }
    tasksByMilestoneId.get(milestoneId).push(task);
  }

  let completedTasks = 0;
  let inProgressTasks = 0;
  let notStartedTasks = 0;

  for (const task of tasksDetails) {
    const bucket = normalizeTaskStatus(task.status);
    if (bucket === "completed") completedTasks += 1;
    else if (bucket === "in_progress") inProgressTasks += 1;
    else notStartedTasks += 1;
  }

  const milestones = milestoneDetails.map((milestone) => {
    const milestoneId = String(milestone.milestone_id ?? "");
    const tasksForMilestone = tasksByMilestoneId.get(milestoneId) || [];
    const totalTasks = tasksForMilestone.length;
    const completedForMilestone = tasksForMilestone.filter(
      (t) => normalizeTaskStatus(t.status) === "completed",
    ).length;

    const percentage =
      totalTasks === 0
        ? 0
        : Math.round((completedForMilestone / totalTasks) * 100);

    const milestoneStatus =
      totalTasks === 0
        ? "Not Started"
        : percentage === 100
          ? "Completed"
          : completedForMilestone > 0 ||
              tasksForMilestone.some(
                (t) => normalizeTaskStatus(t.status) === "in_progress",
              )
            ? "In Progress"
            : "Not Started";

    return {
      milestone_id: milestone.milestone_id,
      milestone_name: milestone.milestone_title,
      total_tasks: totalTasks,
      completed_tasks: completedForMilestone,
      percentage,
      status: milestoneStatus,
    };
  });

  const completedMilestones = milestones.filter(
    (m) => m.status === "Completed",
  ).length;

  return {
    milestones: {
      total: milestones.length,
      completed: completedMilestones,
      percentage:
        milestones.length === 0
          ? 0
          : Math.round((completedMilestones / milestones.length) * 100),
    },
    tasks: {
      total: tasksDetails.length,
      completed: completedTasks,
      in_progress: inProgressTasks,
      not_started: notStartedTasks,
    },
    milestoneBreakdown: milestones,
  };
}

// Converts effort/buffer days to hours at HRS_PER_DAY, rounded to 2 decimals
function computeEffortHours(effortDays, bufferDays) {
  const round2 = (n) => Math.round(n * 100) / 100;
  const effortHours = round2((Number(effortDays) || 0) * HRS_PER_DAY);
  const bufferHours = round2((Number(bufferDays) || 0) * HRS_PER_DAY);
  return {
    effortHours,
    bufferHours,
    totalHours: round2(effortHours + bufferHours),
  };
}

// GET /api/import-project/pms-project-titles — distinct PMS project titles for Step 1's dropdown
const getPmsProjectTitles = async (req, res) => {
  try {
    const empId = req.user?.emp_id;
    const uatToken = getUatToken(empId);
    if (!uatToken) {
      return res.status(401).json({
        message:
          "PMS session not found or expired. Please log in again to refresh your PMS access.",
      });
    }

    const raw = await pmsGet(uatToken, "/api/pms/getAllProjects");
    const projects = extractProjects(raw);

    // Dedup by title
    const titles = [
      ...new Set(projects.map((p) => p.project_title).filter(Boolean)),
    ].sort((a, b) => a.localeCompare(b));

    return res.status(200).json({ titles });
  } catch (err) {
    console.error("Error fetching PMS project titles:", err.message);
    const { status, body } = normalizePMSError(err);
    return res.status(status).json(body);
  }
};

// GET /api/import-project/pms-project-id-by-title — resolves a title to PMS's current project_id
const getPmsProjectIdByTitle = async (req, res) => {
  try {
    const { project_title } = req.query;
    if (!project_title) {
      return res.status(400).json({ message: "project_title is required" });
    }

    const empId = req.user?.emp_id;
    const uatToken = getUatToken(empId);
    if (!uatToken) {
      return res.status(401).json({
        message:
          "PMS session not found or expired. Please log in again to refresh your PMS access.",
      });
    }

    // PMS's own getProjectIdByTitle endpoint
    let match = null;
    try {
      const raw = await pmsGet(uatToken, "/api/pms/getProjectIdByTitle", {
        project_title,
      });
      match = extractProjects(raw)[0] || null;
    } catch (byTitleErr) {
      console.warn(
        `PMS getProjectIdByTitle failed for "${project_title}" (falling back to getAllProjects):`,
        byTitleErr.message,
      );
    }

    if (!match?.project_id) {
      const allProjectsData = await pmsGet(uatToken, "/api/pms/getAllProjects");
      const pmsProjects = extractProjects(allProjectsData);
      const pmsByTitle = buildPmsLookupsByTitle(pmsProjects);
      const anyVersion = pmsByTitle.get(project_title);

      if (!anyVersion) {
        return res.status(404).json({
          message: `No PMS project found for title "${project_title}".`,
        });
      }

      // Found via getAllProjects, so the title genuinely exists in PMS
      return res.status(409).json({
        message: `Project "${project_title}" is ${anyVersion.status || "Unknown"}.`,
        pms_status: anyVersion.status || null,
        project_id: anyVersion.project_id || null,
      });
    }

    return res.status(200).json({
      project_id: match.project_id,
      project_title: match.project_title || project_title,
      status: match.status || null,
    });
  } catch (err) {
    console.error("Error resolving PMS project id by title:", err.message);
    const { status, body } = normalizePMSError(err);
    return res.status(status).json(body);
  }
};

// GET /api/import-project/pms-sync — PMS project details, milestones and tasks for the wizard
const syncPmsProject = async (req, res, next) => {
  try {
    const { projectId } = req.query;

    if (!projectId) {
      return res
        .status(400)
        .json({ message: "projectId (PMS project ID) is required" });
    }

    // authMiddleware has already verified our own JWT and set req.user
    const empId = req.user?.emp_id;
    const uatToken = getUatToken(empId);
    if (!uatToken) {
      return res.status(401).json({
        message:
          "PMS session not found or expired. Please log in again to refresh your PMS access.",
      });
    }

    const data = await pmsGet(uatToken, "/api/pms/getProjectDetails", {
      projectId,
    });

    const { projectDetails, milestoneDetails, tasksDetails } = data || {};

    // PMS doesn't always 404 for a bad/non-existent project ID
    const hasProjectData =
      projectDetails &&
      typeof projectDetails === "object" &&
      Object.keys(projectDetails).length > 0 &&
      (projectDetails.project_id || projectDetails.project_name);

    if (!hasProjectData) {
      return res.status(404).json({
        message: `No project found in PMS for project ID "${projectId}". Please check the ID and try again.`,
      });
    }

    // Only a project in one of IMPORTABLE_PMS_STATUSES (module-level, above) can be imported
    const pmsStatus = String(projectDetails.status || "").toUpperCase();
    if (!IMPORTABLE_PMS_STATUSES.includes(pmsStatus)) {
      return res.status(409).json({
        message: `This PMS project's status is "${projectDetails.status || "Unknown"}" — only ${IMPORTABLE_PMS_STATUSES.join(", ")} projects can be synced/imported.`,
        pms_status: projectDetails.status || null,
      });
    }

    const safeMilestones = milestoneDetails || [];
    const safeTasks = tasksDetails || [];

    return res.status(200).json({
      projectDetails,
      milestoneDetails: safeMilestones,
      tasksDetails: safeTasks,
      stats: computeTaskStats(safeMilestones, safeTasks),
    });
  } catch (err) {
    console.error("Error syncing PMS project:", err.message);

    if (err.response) {
      if (err.response.status === 401) {
        return res.status(401).json({
          message:
            "PMS session expired or invalid. Please log in again to refresh your PMS access.",
        });
      }
      if (err.response.status === 404) {
        return res.status(404).json({
          message: `No project found in PMS for project ID "${req.query.projectId}". Please check the ID and try again.`,
        });
      }
      // Any other PMS error status is passed through
      return res.status(err.response.status).json({
        message:
          err.response.data?.message ||
          "PMS API returned an error while fetching project details.",
      });
    }

    if (err.code === "ECONNABORTED") {
      return res.status(504).json({
        message:
          "PMS API timed out while fetching project details. Please try again.",
      });
    }

    if (err.code === "ENOTFOUND" || err.code === "ECONNREFUSED") {
      return res.status(503).json({
        message: "PMS API is currently unreachable. Please try again later.",
      });
    }

    return res.status(500).json({
      message: "Failed to fetch project details from PMS",
      error: err.message,
    });
  }
};

// GET /api/import-project/roles — distinct roles from role_task_catalog for Effort Estimate
const getRoles = async (req, res, next) => {
  try {
    const rows = await query(
      `SELECT DISTINCT role FROM role_task_catalog ORDER BY role ASC`,
    );

    const roles = rows.map((r) => r.role);

    return res.status(200).json({ roles });
  } catch (err) {
    return next(err);
  }
};

// GET /api/import-project/task-catalog?role=BA — task names for a role from role_task_catalog
const getTaskCatalogByRole = async (req, res, next) => {
  try {
    const { role } = req.query;

    if (!role) {
      return res.status(400).json({ message: "role is required" });
    }

    const rows = await query(
      `SELECT task_name, unit_type
         FROM role_task_catalog
        WHERE role = ?
        ORDER BY id ASC`,
      [role],
    );

    return res.status(200).json({
      taskTypes: rows.map((r) => r.task_name),
    });
  } catch (err) {
    return next(err);
  }
};

// GET /api/import-project/employees — active employees for Effort Estimate's "+ Add Member"
const getActiveEmployees = async (req, res, next) => {
  try {
    const employees = await getActiveEmployeesFromHRMS();
    return res.status(200).json({ employees });
  } catch (err) {
    return next(err);
  }
};

// GET /api/import-project/me — logged-in user's display name
const getCurrentUser = async (req, res, next) => {
  try {
    const empId = req.user?.emp_id;
    if (!empId) {
      return res.status(401).json({ message: "No emp_id on token" });
    }

    const empNameMap = await getEmployeeNameMapFromHRMS();

    return res
      .status(200)
      .json({ emp_id: empId, emp_name: empNameMap.get(String(empId)) || null });
  } catch (err) {
    return next(err);
  }
};

// GET /api/import-project/project-types — Project Type dropdown options
const getProjectTypes = (req, res) => {
  return res.status(200).json({
    projectTypes: PROJECT_TYPES,
    defaultProjectType: DEFAULT_PROJECT_TYPE,
  });
};

// GET /api/import-project/tech-stacks — Tech Stack multi-select options
const getTechStacks = async (req, res, next) => {
  try {
    const techStacks = await query(
      `SELECT tech_stack_id, tech_stack_name
         FROM tech_stack_master
        WHERE is_active = 1
        ORDER BY tech_stack_name ASC`,
    );
    return res.status(200).json({ techStacks });
  } catch (err) {
    return next(err);
  }
};

// Turns the ids sent by the frontend into the comma-separated string stored in
async function normalizeTechStackIds(techStackIds) {
  const ids = [
    ...new Set(
      (Array.isArray(techStackIds) ? techStackIds : [])
        .map((v) => Number(v))
        .filter((v) => Number.isInteger(v) && v > 0),
    ),
  ];
  if (ids.length === 0) return null;

  // One placeholder per id, since prepared statements don't expand arrays
  const valid = await query(
    `SELECT tech_stack_id FROM tech_stack_master
      WHERE is_active = 1 AND tech_stack_id IN (${ids.map(() => "?").join(",")})`,
    ids,
  );
  const kept = new Set(valid.map((r) => r.tech_stack_id));
  const out = ids.filter((id) => kept.has(id));
  return out.length ? out.join(",") : null;
}

// GET /api/import-project/documents — the fixed document_master list for the checklist
const getDocumentMaster = async (req, res, next) => {
  try {
    const documents = await query(
      `SELECT document_id, document_name FROM document_master ORDER BY document_id ASC`,
    );

    return res.status(200).json({ documents });
  } catch (err) {
    return next(err);
  }
};

// POST /api/import-project — saves the wizard (project_info, task_info, effort, documents) in one transaction
const createProjectInfo = async (req, res, next) => {
  const {
    pms_project_id,
    pms_project_title,
    project_info = {},
    tasks = [],
    effort_estimates = [],
    documents = [],
  } = req.body || {};

  if (!pms_project_id) {
    return res.status(400).json({ message: "pms_project_id is required" });
  }

  const {
    project_type,
    nbd_id,
    o2d_id,
    project_code,
    sub_category,
    tech_lead_emp_id,
    project_manager_emp_id,
    tech_stack_ids,
  } = project_info;

  const uploadedBy = req.user?.emp_id || null;

  let connection;
  try {
    connection = await quantifyPool.getConnection();
    await connection.beginTransaction();

    // project_info (description is PMS-owned, never stored)
    const [projectResult] = await connection.execute(
      `INSERT INTO project_info
         (project_id, project_title, project_type, nbd_id, o2d_id, project_code, sub_category,
          tech_lead_emp_id, project_manager_emp_id, tech_stack_ids)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        pms_project_id,
        pms_project_title || null,
        project_type || null,
        nbd_id || null,
        o2d_id || null,
        project_code || null,
        sub_category || null,
        tech_lead_emp_id || null,
        project_manager_emp_id || null,
        await normalizeTechStackIds(tech_stack_ids),
      ],
    );

    const projectInfoId = projectResult.insertId;

    // task_info: Task Info is read-only, only task id, uuid and owner are kept
    for (const task of tasks) {
      const { pms_task_id, task_uuid, emp_id } = task;

      if (!pms_task_id) {
        continue;
      }

      await connection.execute(
        `INSERT INTO task_info (project_info_id, task_id, task_uuid, emp_id)
         VALUES (?, ?, ?, ?)`,
        [projectInfoId, pms_task_id, task_uuid || null, emp_id || null],
      );
    }

    // effort_estimate: hours are stored alongside days
    for (const estimate of effort_estimates) {
      const { emp_id, role, effort_days, buffer_days } = estimate;

      if (!emp_id || !role) {
        continue; // an effort row with no member/role attached to it isn't useful
      }

      const { effortHours, bufferHours, totalHours } = computeEffortHours(
        effort_days,
        buffer_days,
      );

      await connection.execute(
        `INSERT INTO effort_estimate
           (project_info_id, emp_id, role, effort_days, effort_hours, buffer_days, buffer_hours, total_hours)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          projectInfoId,
          emp_id,
          role,
          effort_days ?? null,
          effortHours,
          buffer_days ?? null,
          bufferHours,
          totalHours,
        ],
      );
    }

    // document_checklist: a master document (document_id) or a custom one (name only)
    for (const doc of documents) {
      const { document_id, document_name, sharepoint_url } = doc;

      if (!sharepoint_url || (!document_id && !document_name)) {
        continue; // no link yet -> stays unset ("—") on the frontend, no row needed
      }

      await connection.execute(
        `INSERT INTO document_checklist
           (project_info_id, document_id, custom_document_name, sharepoint_url, status, uploaded_by, uploaded_date)
         VALUES (?, ?, ?, ?, 'Uploaded', ?, NOW())`,
        [
          projectInfoId,
          document_id || null,
          document_id ? null : document_name || null,
          sharepoint_url,
          uploadedBy,
        ],
      );
    }

    await connection.commit();

    return res.status(201).json({
      message: "Project imported successfully",
      project_info_id: projectInfoId,
      pms_project_id,
    });
  } catch (err) {
    if (connection) {
      await connection.rollback();
    }

    console.error("Error creating imported project:", err.message);

    if (err.code === "ER_DUP_ENTRY") {
      return res.status(409).json({
        message: "This project has already been imported",
        error: err.message,
      });
    }

    if (
      err.code === "ER_NO_REFERENCED_ROW" ||
      err.code === "ER_NO_REFERENCED_ROW_2"
    ) {
      return res.status(400).json({
        message:
          "Invalid reference in payload (check document_id/task_id values)",
        error: err.message,
      });
    }

    return res.status(500).json({
      message: "Failed to create imported project",
      error: err.message,
    });
  } finally {
    if (connection) {
      connection.release();
    }
  }
};

// Re-points a stored project_id to PMS's current version (PMS mints a new id per version)

// GET /api/import-project — Projects list: our project_info rows merged with live PMS fields
const getImportedProjects = async (req, res, next) => {
  try {
    const localRows = await query(
      `SELECT project_info_id, project_id, project_title, project_type, nbd_id, o2d_id,
              project_code, sub_category, created_at
         FROM project_info
        ORDER BY project_info_id DESC`,
    );

    if (localRows.length === 0) {
      return res.status(200).json({ projects: [] });
    }

    // authMiddleware has already verified our own JWT and set req.user
    const empId = req.user?.emp_id;
    const uatToken = getUatToken(empId);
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
      console.error("Error fetching PMS projects for listing:", pmsErr.message);
      // Fall through with pmsProjects = []
    }

    const pmsByProjectId = new Map(
      pmsProjects.map((p) => [String(p.project_id || p.id), p]),
    );
    const pmsByTitle = buildPmsLookupsByTitle(pmsProjects);

    const projects = await Promise.all(
      localRows.map(async (row) => {
        // Re-point to the current PMS version before merging live fields
        const pmsProject = pmsProjects.length
          ? await resolveCurrentPmsProject(row, pmsByProjectId, pmsByTitle)
          : pmsByProjectId.get(String(row.project_id));
        const classification = classifyPmsProject(pmsProject);

        return {
          project_info_id: row.project_info_id,
          project_id: row.project_id,
          // PMS-owned fields (title falls back to the one stored at import)
          project_title:
            pmsProject?.project_title ||
            pmsProject?.title ||
            row.project_title ||
            null,
          customer_name: pmsProject?.customer_name || null,
          // Our computed status replaces PMS's raw status; pms_status kept for reference
          status: classification?.status || null,
          sub_status: classification?.subStatus || null,
          pms_status: pmsProject?.status || null,
          planned_start_date: pmsProject?.planned_start_date || null,
          planned_end_date: pmsProject?.planned_end_date || null,
          actual_start_date: pmsProject?.actual_start_date || null,
          actual_end_date: pmsProject?.actual_end_date || null,
          description: pmsProject?.description || null,
          // project_coordinator maps to the Owner column
          project_coordinator: pmsProject?.project_coordinator || null,
          // ── Locally owned ─────────────────────────────────────────────
          project_type: row.project_type,
          nbd_id: row.nbd_id,
          o2d_id: row.o2d_id,
          project_code: row.project_code,
          sub_category: row.sub_category,
          created_at: row.created_at,
        };
      }),
    );

    return res.status(200).json({ projects });
  } catch (err) {
    return next(err);
  }
};

// GET /api/import-project/:projectInfoId — project view: info, tasks, effort, documents and overview
const getProjectView = async (req, res, next) => {
  try {
    const { projectInfoId } = req.params;

    const projectRows = await query(
      `SELECT project_info_id, project_id, project_title, project_type, nbd_id, o2d_id,
              project_code, sub_category, tech_lead_emp_id, project_manager_emp_id, tech_stack_ids, created_at
         FROM project_info
        WHERE project_info_id = ?`,
      [projectInfoId],
    );

    if (projectRows.length === 0) {
      return res.status(404).json({ message: "Imported project not found" });
    }

    const project = projectRows[0];

    // Loaded before the PMS calls so task_uuid backfill can run first
    const taskInfoRows = await query(
      `SELECT task_id, task_uuid, emp_id, role, task_type, unit
         FROM task_info
        WHERE project_info_id = ?`,
      [projectInfoId],
    );

    // Non-fatal task_info housekeeping against the current tasksDetails snapshot
    function backfillTaskUuidsFrom(tasksSnapshot) {
      const updates = [];
      for (const t of tasksSnapshot || []) {
        const tid = String(t.task_id ?? "");
        if (!tid || !t.task_uuid) continue;
        const row = taskInfoRows.find((r) => String(r.task_id) === tid);
        if (row && !row.task_uuid) {
          row.task_uuid = t.task_uuid; // keep in-memory row in sync immediately
          updates.push({ taskId: tid, uuid: t.task_uuid });
        }
      }
      return updates;
    }

    // One PMS call serves the Project Info tab AND the Task Info tab
    const empId = req.user?.emp_id;
    const uatToken = getUatToken(empId);

    let projectDetails = null;
    let milestoneDetails = [];
    let tasksDetails = [];
    let uuidBackfills = [];

    if (uatToken) {
      try {
        const data = await pmsGet(uatToken, "/api/pms/getProjectDetails", {
          projectId: project.project_id,
        });

        projectDetails = data?.projectDetails || null;
        milestoneDetails = data?.milestoneDetails || [];
        tasksDetails = data?.tasksDetails || [];

        // Stored project_id came up empty or INACTIVE
        const isStale =
          !projectDetails ||
          String(projectDetails.status || "").toUpperCase() === "INACTIVE";
        if (isStale && project.project_title) {
          // Backfill task_uuid from the old snapshot before switching to the new version
          uuidBackfills.push(...backfillTaskUuidsFrom(tasksDetails));

          const allProjectsData = await pmsGet(
            uatToken,
            "/api/pms/getAllProjects",
          );
          const pmsProjects =
            allProjectsData?.projects || allProjectsData || [];
          const pmsByProjectId = new Map(
            (Array.isArray(pmsProjects) ? pmsProjects : []).map((p) => [
              String(p.project_id),
              p,
            ]),
          );
          const pmsByTitle = buildPmsLookupsByTitle(
            Array.isArray(pmsProjects) ? pmsProjects : [],
          );
          const latest = await resolveCurrentPmsProject(
            project,
            pmsByProjectId,
            pmsByTitle,
          );
          if (
            latest &&
            String(latest.project_id) !== String(project.project_id)
          ) {
            // resolveCurrentPmsProject already updated project.project_id in place.
          }
          if (project.project_id) {
            const refetched = await pmsGet(
              uatToken,
              "/api/pms/getProjectDetails",
              { projectId: project.project_id },
            );
            projectDetails = refetched?.projectDetails || projectDetails;
            milestoneDetails = refetched?.milestoneDetails || milestoneDetails;
            tasksDetails = refetched?.tasksDetails || tasksDetails;
          }
        }
      } catch (pmsErr) {
        console.error(
          "Error fetching PMS project details for view:",
          pmsErr.message,
        );
        // Fall through with nulls/empty arrays
      }
    }

    // ── Project Info tab ─────────────────────────────────────────────────
    const projectStatus = classifyPmsProject(projectDetails);
    const projectInfoTab = {
      project_info_id: project.project_info_id,
      // ── PMS-owned (live, never persisted by us) ──────────────────────
      pms_id: project.project_id,
      // Live PMS title, falling back to the title stored at import
      project_name:
        projectDetails?.project_title ||
        projectDetails?.title ||
        project.project_title ||
        null,
      customer_name: projectDetails?.customer_name || null,
      presale_id:
        projectDetails?.presales_id || projectDetails?.presale_id || null,
      start_date: projectDetails?.planned_start_date || null,
      end_date: projectDetails?.planned_end_date || null,
      // Explicit planned vs actual
      planned_start_date: projectDetails?.planned_start_date || null,
      planned_end_date: projectDetails?.planned_end_date || null,
      actual_start_date: projectDetails?.actual_start_date || null,
      actual_end_date: projectDetails?.actual_end_date || null,
      // Same computed status as the Dashboard and Projects list (helpers/projectHealth.js)
      project_status: projectStatus?.status || null,
      project_sub_status: projectStatus?.subStatus || null,
      pms_status: projectDetails?.status || null,
      description: projectDetails?.description || null,
      project_coordinator: projectDetails?.project_coordinator || null,
      // ── Locally owned ─────────────────────────────────────────────────
      project_type: project.project_type,
      nbd_id: project.nbd_id,
      o2d_id: project.o2d_id,
      project_code: project.project_code,
      sub_category: project.sub_category,
      tech_lead_emp_id: project.tech_lead_emp_id || null,
      project_manager_emp_id: project.project_manager_emp_id || null,
      // tech_lead_name / project_manager_name / tech_stacks are filled in below
      created_at: project.created_at,
    };

    // Task Info tab
    const taskInfoByTaskId = new Map(
      taskInfoRows.map((row) => [String(row.task_id), row]),
    );
    const taskInfoByUuid = new Map(
      taskInfoRows
        .filter((row) => row.task_uuid)
        .map((row) => [row.task_uuid, row]),
    );

    // task_info housekeeping against the final tasksDetails: uuid backfills and task_id remaps
    const taskRemaps = []; // { oldTaskId, newTaskId }
    uuidBackfills.push(...backfillTaskUuidsFrom(tasksDetails));
    for (const t of tasksDetails) {
      const taskId = String(t.task_id ?? "");
      if (!taskId) continue;
      if (taskInfoByTaskId.has(taskId)) continue;
      if (t.task_uuid && taskInfoByUuid.has(t.task_uuid)) {
        const row = taskInfoByUuid.get(t.task_uuid);
        const oldTaskId = String(row.task_id);
        if (oldTaskId !== taskId) {
          taskRemaps.push({ oldTaskId, newTaskId: taskId });
          row.task_id = taskId; // keep the in-memory row in sync
          // Keep in-memory lookups in sync with the remap
          taskInfoByTaskId.set(taskId, row);
        }
      }
    }
    if (taskRemaps.length || uuidBackfills.length) {
      try {
        // Backfills must be written before remaps
        for (const { taskId, uuid } of uuidBackfills) {
          await query(
            `UPDATE task_info SET task_uuid = ? WHERE project_info_id = ? AND task_id = ? AND task_uuid IS NULL`,
            [uuid, projectInfoId, taskId],
          );
        }
        for (const { oldTaskId, newTaskId } of taskRemaps) {
          await query(
            `UPDATE task_info SET task_id = ? WHERE project_info_id = ? AND task_id = ?`,
            [newTaskId, projectInfoId, oldTaskId],
          );
          console.log(
            `project_info_id=${projectInfoId}: task_info task_id ${oldTaskId} -> ${newTaskId} (matched by task_uuid, new PMS version)`,
          );
        }
      } catch (remapErr) {
        console.error(
          `Failed to remap/backfill task_info for project_info_id=${projectInfoId}:`,
          remapErr.message,
        );
        // Non-fatal
      }
    }

    // Tasks link to milestones via project_milestone_id
    const tasksByMilestoneId = new Map();
    for (const task of tasksDetails) {
      const milestoneId = String(task.project_milestone_id ?? "");
      if (!tasksByMilestoneId.has(milestoneId)) {
        tasksByMilestoneId.set(milestoneId, []);
      }
      tasksByMilestoneId.get(milestoneId).push(task);
    }

    // "Last Completed": each employee's most recently completed task
    const completedByRecency = tasksDetails
      .filter((t) => t.status === "COMPLETED")
      .sort((a, b) => {
        const da = new Date(a.actual_end_date || 0).getTime() || 0;
        const db = new Date(b.actual_end_date || 0).getTime() || 0;
        if (db !== da) return db - da;
        return (Number(b.task_id) || 0) - (Number(a.task_id) || 0);
      });
    const lastCompletedTaskIds = new Set();
    const seenEmp = new Set();
    for (const t of completedByRecency) {
      const empKey = t.emp_id ?? t.emp_name ?? null;
      if (empKey == null || seenEmp.has(empKey)) continue;
      seenEmp.add(empKey);
      lastCompletedTaskIds.add(t.task_id);
    }

    const milestones = milestoneDetails.map((milestone) => {
      const milestoneId = String(milestone.milestone_id ?? "");
      const pmsTasksForMilestone = tasksByMilestoneId.get(milestoneId) || [];

      const tasks = pmsTasksForMilestone.map((t) => {
        const taskId = t.task_id;
        const overlay = taskInfoByTaskId.get(String(taskId)) || {};

        return {
          task_id: taskId,
          // PMS's stable per-task id, sent back on save
          task_uuid: t.task_uuid || null,
          // ── PMS-owned (live, never persisted by us) ──────────────────
          task_title: t.task_title || null,
          owner: t.emp_name || t.emp_id || null,
          planned_start_date: t.planned_start_date || null,
          planned_end_date: t.planned_end_date || null,
          actual_start_date: t.actual_start_date || null,
          actual_end_date: t.actual_end_date || null,
          dependency:
            t.dependency && t.dependency !== "NO" ? t.dependency : null,
          status: t.status || null,
          risk_category: t.risk_category ?? null,
          remark: t.remark ?? null,
          allocation: t.allocation ?? null,
          // ── Locally owned (editable, from task_info) ─────────────────
          emp_id: overlay.emp_id ?? null,
          pms_emp_id: t.emp_id ?? null, // PMS's own assignee (raw), used for per-person task stats
          role: overlay.role ?? null,
          task_type: overlay.task_type ?? null,
          unit: overlay.unit ?? null,
          // ── Derived (see completedByRecency above) ────────────────────
          is_last_completed: lastCompletedTaskIds.has(taskId),
        };
      });

      const completedTasks = tasks.filter(
        (t) => normalizeTaskStatus(t.status) === "completed",
      ).length;
      const percentage =
        tasks.length === 0
          ? 0
          : Math.round((completedTasks / tasks.length) * 100);
      const milestoneStatus =
        tasks.length === 0
          ? "Not Started"
          : percentage === 100
            ? "Completed"
            : completedTasks > 0 ||
                tasks.some(
                  (t) => normalizeTaskStatus(t.status) === "in_progress",
                )
              ? "In Progress"
              : "Not Started";

      return {
        milestone_id: milestone.milestone_id,
        milestone_name: milestone.milestone_title,
        total_tasks: tasks.length,
        completed_tasks: completedTasks,
        percentage,
        status: milestoneStatus,
        tasks,
      };
    });

    const taskInfoTab = {
      stats: computeTaskStats(milestoneDetails, tasksDetails),
      milestones,
    };

    // Effort Estimate tab (emp_name resolved from HRMS, never stored)
    const empNameMap = await getEmployeeNameMapFromHRMS();

    // Project Info tab: Tech Lead / Project Manager names from HRMS, and tech stack names
    projectInfoTab.tech_lead_name = projectInfoTab.tech_lead_emp_id
      ? empNameMap.get(String(projectInfoTab.tech_lead_emp_id)) || null
      : null;
    projectInfoTab.project_manager_name = projectInfoTab.project_manager_emp_id
      ? empNameMap.get(String(projectInfoTab.project_manager_emp_id)) || null
      : null;
    const savedTechStackIds = String(project.tech_stack_ids || "")
      .split(",")
      .map((v) => Number(v))
      .filter((v) => Number.isInteger(v) && v > 0);
    const techStackRows = savedTechStackIds.length
      ? await query(
          `SELECT tech_stack_id, tech_stack_name
             FROM tech_stack_master
            WHERE tech_stack_id IN (${savedTechStackIds.map(() => "?").join(",")})
            ORDER BY tech_stack_name ASC`,
          savedTechStackIds,
        )
      : [];
    projectInfoTab.tech_stacks = techStackRows;
    projectInfoTab.tech_stack_ids = savedTechStackIds;

    const effortRowsRaw = await query(
      `SELECT ee.emp_id, ee.role, ee.effort_days, ee.effort_hours,
              ee.buffer_days, ee.buffer_hours, ee.total_hours
         FROM effort_estimate ee
        WHERE ee.project_info_id = ?`,
      [projectInfoId],
    );
    const effortRows = effortRowsRaw.map((r) => ({
      ...r,
      emp_name: empNameMap.get(String(r.emp_id)) || null,
    }));

    const effort_estimates = {
      members: effortRows,
      overall_total_hours: effortRows.reduce(
        (sum, r) => sum + Number(r.total_hours || 0),
        0,
      ),
    };

    // Project Overview tab
    let loggedHoursByEmpId = new Map();
    let hrmsEmployeesByEmpId = new Map();
    if (project.sub_category) {
      try {
        const hrms = await fetchCategoryTimesheetsGroupedByEmployee(
          project.sub_category,
        );
        if (hrms?.success !== false) {
          hrmsEmployeesByEmpId = new Map(
            (hrms.data || [])
              .filter((r) => r.employee_id != null)
              .map((r) => [String(r.employee_id), r]),
          );
          loggedHoursByEmpId = new Map(
            [...hrmsEmployeesByEmpId].map(([employeeId, r]) => [
              employeeId,
              Number(r.total_hours) || 0,
            ]),
          );
        }
      } catch (hrmsErr) {
        console.error(
          "Error fetching HRMS logged hours for project overview:",
          hrmsErr.message,
        );
        // Falls through with an empty map — logged_hours stays 0 rather than failing the tab.
      }
    }

    const allTasks = milestones.flatMap((m) => m.tasks);

    // Per-role task counts (Tasks/Done/Pending/Units)
    const taskStatsByRole = new Map();
    for (const t of allTasks) {
      if (!t.role) continue; // no role overlay set on this task yet — not counted
      if (!taskStatsByRole.has(t.role)) {
        taskStatsByRole.set(t.role, {
          tasks: 0,
          done: 0,
          pending: 0,
          units: 0,
        });
      }
      const s = taskStatsByRole.get(t.role);
      s.tasks += 1;
      s.units += Number(t.unit) || 0;
      if (normalizeTaskStatus(t.status) === "completed") s.done += 1;
      else s.pending += 1;
    }
    const EMPTY_STATS = { tasks: 0, done: 0, pending: 0, units: 0 };

    // Per-assignee task counts from PMS
    const normName = (v) =>
      String(v ?? "")
        .trim()
        .toLowerCase();
    const taskStatsByAssignee = new Map(); // key: `id:<emp_id>` or `name:<emp_name>`
    const addAssigneeStat = (key, t) => {
      if (!taskStatsByAssignee.has(key)) {
        taskStatsByAssignee.set(key, {
          tasks: 0,
          done: 0,
          pending: 0,
          units: 0,
          pendingTasks: [],
        });
      }
      const st = taskStatsByAssignee.get(key);
      st.tasks += 1;
      st.units += Number(t.unit) || 0;
      if (normalizeTaskStatus(t.status) === "completed") st.done += 1;
      else {
        st.pending += 1;
        st.pendingTasks.push(t);
      }
    };
    for (const t of allTasks) {
      // Registered under BOTH id and name (when both exist) so a member can be matched either way
      if (t.pms_emp_id != null && t.pms_emp_id !== "")
        addAssigneeStat(`id:${normName(t.pms_emp_id)}`, t);
      if (t.owner) addAssigneeStat(`name:${normName(t.owner)}`, t);
    }
    const assigneeStatsFor = (empId, empName) =>
      taskStatsByAssignee.get(`id:${normName(empId)}`) ||
      taskStatsByAssignee.get(`name:${normName(empName)}`) ||
      null;

    // Team Members table: one row per person
    const teamMembersMap = new Map();
    for (const row of effortRows) {
      if (!teamMembersMap.has(row.emp_id)) {
        teamMembersMap.set(row.emp_id, {
          emp_id: row.emp_id,
          emp_name: row.emp_name,
          role: null, // set below: every distinct role, comma-separated
          roles: [],
          roleStats: [],
          alloc_hours: 0,
          logged_hours: loggedHoursByEmpId.get(String(row.emp_id)) || 0,
          tasks: 0,
          done: 0,
          pending: 0,
          units: 0,
        });
      }
      const m = teamMembersMap.get(row.emp_id);
      m.alloc_hours += Number(row.total_hours) || 0;
      // Role stats are credited once per distinct role
      if (row.role && !m.roles.includes(row.role)) {
        m.roles.push(row.role);
        m.roleStats.push(taskStatsByRole.get(row.role) || EMPTY_STATS);
      }
    }
    // Task stats: the member's own PMS-assigned tasks when there are any
    for (const m of teamMembersMap.values()) {
      const own = assigneeStatsFor(m.emp_id, m.emp_name);
      const st =
        own ||
        m.roleStats.reduce(
          (acc, r) => ({
            tasks: acc.tasks + r.tasks,
            done: acc.done + r.done,
            pending: acc.pending + r.pending,
            units: acc.units + r.units,
          }),
          { ...EMPTY_STATS },
        );
      m.tasks = st.tasks;
      m.done = st.done;
      m.pending = st.pending;
      m.units = st.units;
    }

    // Also include PMS assignees not yet added to Effort Estimate
    const pmsOnlyByIdentity = new Map(); // key: same id:/name: scheme as taskStatsByAssignee
    for (const t of allTasks) {
      const key =
        t.pms_emp_id != null && t.pms_emp_id !== ""
          ? `id:${normName(t.pms_emp_id)}`
          : t.owner
            ? `name:${normName(t.owner)}`
            : null;
      if (!key) continue;
      if (!pmsOnlyByIdentity.has(key)) {
        pmsOnlyByIdentity.set(key, {
          emp_id: t.pms_emp_id ?? null,
          emp_name: empNameMap.get(String(t.pms_emp_id)) || t.owner || null,
          stats: { tasks: 0, done: 0, pending: 0, units: 0 },
        });
      }
      const entry = pmsOnlyByIdentity.get(key);
      entry.stats.tasks += 1;
      entry.stats.units += Number(t.unit) || 0;
      if (normalizeTaskStatus(t.status) === "completed") entry.stats.done += 1;
      else entry.stats.pending += 1;
    }
    for (const { emp_id, emp_name, stats } of pmsOnlyByIdentity.values()) {
      // Skip people already covered by an effort_estimate row
      const already = [...teamMembersMap.values()].some(
        (m) =>
          (emp_id != null && normName(m.emp_id) === normName(emp_id)) ||
          (emp_name != null && normName(m.emp_name) === normName(emp_name)),
      );
      if (already) continue;
      teamMembersMap.set(emp_id != null ? emp_id : `name:${emp_name}`, {
        emp_id,
        emp_name,
        role: null,
        roles: [],
        roleStats: [],
        alloc_hours: 0,
        logged_hours: loggedHoursByEmpId.get(String(emp_id)) || 0,
        tasks: stats.tasks,
        done: stats.done,
        pending: stats.pending,
        units: stats.units,
      });
    }

    // Also include employees with HRMS timesheets for this project but no PMS tasks
    for (const [employeeId, hrmsEmployee] of hrmsEmployeesByEmpId) {
      const existingMember = [...teamMembersMap.values()].find(
        (m) =>
          normName(m.emp_id) === normName(employeeId) ||
          (m.emp_id == null &&
            hrmsEmployee.employee_name &&
            normName(m.emp_name) === normName(hrmsEmployee.employee_name)),
      );
      if (existingMember) {
        existingMember.emp_id ??= hrmsEmployee.employee_id;
        existingMember.logged_hours = loggedHoursByEmpId.get(employeeId) || 0;
        continue;
      }

      teamMembersMap.set(employeeId, {
        emp_id: hrmsEmployee.employee_id,
        emp_name: hrmsEmployee.employee_name || null,
        role: null,
        roles: [],
        roleStats: [],
        alloc_hours: 0,
        logged_hours: loggedHoursByEmpId.get(employeeId) || 0,
        tasks: 0,
        done: 0,
        pending: 0,
        units: 0,
      });
    }

    const team_members = [...teamMembersMap.values()].map(
      ({ roleStats, ...m }) => ({
        ...m,
        role: m.roles.join(", ") || null,
      }),
    );

    // Task Allocation & Timesheet Details table: one row per person
    const task_allocation = team_members.map((m) => {
      const allocHours = Math.round(m.alloc_hours * 100) / 100;
      const loggedHours = m.logged_hours;
      // One member's pending tasks, keyed as one person so same-date days count once
      const memberPendingHours = pendingTaskHours(
        (assigneeStatsFor(m.emp_id, m.emp_name)?.pendingTasks || []).map(
          (t) => ({
            ...t,
            pms_emp_id: "member",
          }),
        ),
      );
      const memberStatus = memberTaskStatus({
        tasks: m.tasks,
        pending: m.pending,
        allocHours,
        loggedHours,
        pendingHours: memberPendingHours,
      });
      return {
        emp_id: m.emp_id,
        emp_name: m.emp_name,
        role: m.role,
        roles: m.roles,
        units: m.units,
        tasks: m.tasks,
        completed: m.done,
        pending: m.pending,
        alloc_hours: allocHours,
        // Task-completion progress (completed/tasks) from live PMS task status — no HRMS needed.
        progress_percent:
          m.tasks > 0 ? Math.round((m.done / m.tasks) * 100) : 0,
        logged_hours: loggedHours,
        // 0 logged hours against a real allocation IS under-utilization, not "unknown"
        variance_hours:
          allocHours > 0
            ? Math.round((loggedHours - allocHours) * 100) / 100
            : null,
        pending_task_hours: memberPendingHours,
        // Completed / In Progress with On Time / Delayed (helpers/projectHealth.js memberTaskStatus)
        status: memberStatus.status,
        sub_status: memberStatus.subStatus,
      };
    });

    // Project-wide completion % (the header's "Completion" stat)
    const completion_percent =
      allTasks.length === 0
        ? 0
        : Math.round(
            (allTasks.filter(
              (t) => normalizeTaskStatus(t.status) === "completed",
            ).length /
              allTasks.length) *
              100,
          );

    // Sum of the per-member logged hours shown in the Team Members table
    const totalHoursUtilized = team_members.reduce(
      (sum, m) => sum + (Number(m.logged_hours) || 0),
      0,
    );
    const totalPendingTaskHours = pendingTaskHours(allTasks);

    const overview = {
      completion_percent,
      team_members_count: team_members.length,
      total_units: allTasks.reduce((sum, t) => sum + (Number(t.unit) || 0), 0),
      total_hours_allocated: effort_estimates.overall_total_hours,
      total_hours_utilized: totalHoursUtilized,
      total_pending_task_hours: totalPendingTaskHours,
      hours_health: hoursHealth(
        effort_estimates.overall_total_hours,
        totalHoursUtilized,
        totalPendingTaskHours,
      ),
      risk: null,
      team_members,
      task_allocation,
    };

    // Document Checklist tab: LEFT JOIN so every master document shows up
    const documents = await query(
      `SELECT dm.document_id, dm.document_name,
              dc.sharepoint_url, dc.status, dc.uploaded_by AS uploaded_by_emp_id,
              dc.uploaded_date
         FROM document_master dm
         LEFT JOIN document_checklist dc
           ON dc.document_id = dm.document_id AND dc.project_info_id = ?
        ORDER BY dm.document_id ASC`,
      [projectInfoId],
    );

    // Custom documents (no document_master row)
    const customDocuments = await query(
      `SELECT dc.custom_document_name, dc.sharepoint_url, dc.status,
              dc.uploaded_by AS uploaded_by_emp_id, dc.uploaded_date
         FROM document_checklist dc
        WHERE dc.project_info_id = ? AND dc.document_id IS NULL
        ORDER BY dc.uploaded_date ASC`,
      [projectInfoId],
    );

    const documentsWithStatus = [
      ...documents.map((doc) => ({
        document_id: doc.document_id,
        document_name: doc.document_name,
        sharepoint_url: doc.sharepoint_url || null,
        // doc.status is NULL only when the LEFT JOIN found no document_checklist row
        status: doc.status || "—",
        uploaded_by: empNameMap.get(String(doc.uploaded_by_emp_id)) || null,
        uploaded_date: doc.uploaded_date || null,
      })),
      ...customDocuments.map((doc) => ({
        document_id: null,
        document_name: doc.custom_document_name,
        sharepoint_url: doc.sharepoint_url || null,
        status: doc.status || "—",
        uploaded_by: empNameMap.get(String(doc.uploaded_by_emp_id)) || null,
        uploaded_date: doc.uploaded_date || null,
      })),
    ];

    return res.status(200).json({
      project_info: projectInfoTab,
      task_info: taskInfoTab,
      effort_estimates,
      documents: documentsWithStatus,
      overview,
    });
  } catch (err) {
    return next(err);
  }
};

// PUT /api/import-project/:projectInfoId — updates only the sections sent in the body
const updateProjectInfo = async (req, res, next) => {
  const { projectInfoId } = req.params;
  const {
    project_info = {},
    tasks = [],
    effort_estimates = [],
    documents = [],
  } = req.body || {};

  // Each section is only touched when it is sent
  const body = req.body || {};
  const has = (k) => Object.prototype.hasOwnProperty.call(body, k);
  const touchProjectInfo = has("project_info");
  const touchEffort =
    has("effort_estimates") && Array.isArray(effort_estimates);

  const {
    project_type,
    nbd_id,
    o2d_id,
    project_code,
    sub_category,
    tech_lead_emp_id,
    project_manager_emp_id,
    tech_stack_ids,
  } = project_info;

  const uploadedBy = req.user?.emp_id || null;

  let connection;
  try {
    connection = await quantifyPool.getConnection();
    await connection.beginTransaction();

    const [existing] = await connection.execute(
      `SELECT project_info_id FROM project_info WHERE project_info_id = ?`,
      [projectInfoId],
    );

    if (existing.length === 0) {
      await connection.rollback();
      return res.status(404).json({ message: "Imported project not found" });
    }

    // ── project_info ─────────────────────────────────────────────────────
    if (touchProjectInfo)
      await connection.execute(
        `UPDATE project_info
          SET project_type = ?, nbd_id = ?, o2d_id = ?, project_code = ?, sub_category = ?,
              tech_lead_emp_id = ?, project_manager_emp_id = ?
        WHERE project_info_id = ?`,
        [
          project_type || null,
          nbd_id || null,
          o2d_id || null,
          project_code || null,
          sub_category || null,
          tech_lead_emp_id || null,
          project_manager_emp_id || null,
          projectInfoId,
        ],
      );

    // Only updated when tech_stack_ids is sent
    if (touchProjectInfo && Array.isArray(tech_stack_ids)) {
      await connection.execute(
        `UPDATE project_info SET tech_stack_ids = ? WHERE project_info_id = ?`,
        [await normalizeTechStackIds(tech_stack_ids), projectInfoId],
      );
    }

    // task_info upsert: role/task_type/unit are not written, so existing values stay
    for (const task of Array.isArray(tasks) ? tasks : []) {
      const { pms_task_id, task_uuid, emp_id } = task;

      if (!pms_task_id) {
        continue;
      }

      await connection.execute(
        `INSERT INTO task_info (project_info_id, task_id, task_uuid, emp_id)
         VALUES (?, ?, ?, ?)
         ON DUPLICATE KEY UPDATE
           task_uuid = COALESCE(VALUES(task_uuid), task_uuid),
           emp_id = VALUES(emp_id)`,
        [projectInfoId, pms_task_id, task_uuid || null, emp_id || null],
      );
    }

    // ── effort_estimate (full replace) ──────────────────────────────────
    if (touchEffort)
      await connection.execute(
        `DELETE FROM effort_estimate WHERE project_info_id = ?`,
        [projectInfoId],
      );

    for (const estimate of touchEffort ? effort_estimates : []) {
      const { emp_id, role, effort_days, buffer_days } = estimate;

      if (!emp_id || !role) {
        continue;
      }

      const { effortHours, bufferHours, totalHours } = computeEffortHours(
        effort_days,
        buffer_days,
      );

      await connection.execute(
        `INSERT INTO effort_estimate
           (project_info_id, emp_id, role, effort_days, effort_hours, buffer_days, buffer_hours, total_hours)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          projectInfoId,
          emp_id,
          role,
          effort_days ?? null,
          effortHours,
          buffer_days ?? null,
          bufferHours,
          totalHours,
        ],
      );
    }

    // document_checklist upsert: same rule as Create Project
    for (const doc of Array.isArray(documents) ? documents : []) {
      const { document_id, document_name, sharepoint_url } = doc;

      if (!sharepoint_url || (!document_id && !document_name)) {
        continue;
      }

      await connection.execute(
        `INSERT INTO document_checklist
           (project_info_id, document_id, custom_document_name, sharepoint_url, status, uploaded_by, uploaded_date)
         VALUES (?, ?, ?, ?, 'Uploaded', ?, NOW())
         ON DUPLICATE KEY UPDATE
           sharepoint_url = VALUES(sharepoint_url),
           status = VALUES(status),
           uploaded_by = VALUES(uploaded_by),
           uploaded_date = VALUES(uploaded_date)`,
        [
          projectInfoId,
          document_id || null,
          document_id ? null : document_name || null,
          sharepoint_url,
          uploadedBy,
        ],
      );
    }

    await connection.commit();

    return res.status(200).json({
      message: "Project updated successfully",
      project_info_id: Number(projectInfoId),
    });
  } catch (err) {
    if (connection) {
      await connection.rollback();
    }

    console.error("Error updating imported project:", err.message);

    if (
      err.code === "ER_NO_REFERENCED_ROW" ||
      err.code === "ER_NO_REFERENCED_ROW_2"
    ) {
      return res.status(400).json({
        message:
          "Invalid reference in payload (check document_id/task_id values)",
        error: err.message,
      });
    }

    return res.status(500).json({
      message: "Failed to update imported project",
      error: err.message,
    });
  } finally {
    if (connection) {
      connection.release();
    }
  }
};

module.exports = {
  getPmsProjectTitles,
  getPmsProjectIdByTitle,
  syncPmsProject,
  getRoles,
  getTaskCatalogByRole,
  getActiveEmployees,
  getCurrentUser,
  getProjectTypes,
  getTechStacks,
  getDocumentMaster,
  createProjectInfo,
  updateProjectInfo,
  getImportedProjects,
  getProjectView,
};
