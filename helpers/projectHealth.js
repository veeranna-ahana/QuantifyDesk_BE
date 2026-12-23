function normalizeTaskStatus(rawStatus) {
  const status = String(rawStatus || "").toUpperCase();
  if (status === "COMPLETED") return "completed";
  if (status === "STARTED") return "in_progress";
  return "not_started";
}

const MAIN_STATUS = {
  IN_PROGRESS: "In Progress",
  ON_HOLD: "On Hold",
  COMPLETED: "Completed",
};

const SUB_STATUS = {
  ON_TIME: "On Time",
  DELAYED: "Delayed",
};

// Fixed order used by the Health Overview, Status Distribution and filters
const HEALTH_BUCKETS = [
  { key: "in_progress_on_time", status: MAIN_STATUS.IN_PROGRESS, sub_status: SUB_STATUS.ON_TIME, label: "On Time" },
  { key: "in_progress_delayed", status: MAIN_STATUS.IN_PROGRESS, sub_status: SUB_STATUS.DELAYED, label: "Delayed" },
  { key: "on_hold", status: MAIN_STATUS.ON_HOLD, sub_status: null, label: "On Hold" },
  { key: "completed_on_time", status: MAIN_STATUS.COMPLETED, sub_status: SUB_STATUS.ON_TIME, label: "On-Time Completion" },
  { key: "completed_delayed", status: MAIN_STATUS.COMPLETED, sub_status: SUB_STATUS.DELAYED, label: "Delayed Completion" },
];

// Calendar-day number for a date string, ignoring time and time zone; null if not a date
function dayNumber(value) {
  if (!value) return null;
  const match = String(value).match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (match) return Date.UTC(+match[1], +match[2] - 1, +match[3]) / 86400000;
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return null;
  return Date.UTC(date.getFullYear(), date.getMonth(), date.getDate()) / 86400000;
}

function todayNumber() {
  const now = new Date();
  return Date.UTC(now.getFullYear(), now.getMonth(), now.getDate()) / 86400000;
}

// Main status from PMS state, sub status from planned vs actual start/end dates
function classifyProject({
  rawStatus,
  plannedStartDate,
  plannedEndDate,
  actualStartDate,
  actualEndDate,
}) {
  const pmsStatus = String(rawStatus || "").trim().toUpperCase();
  const plannedStart = dayNumber(plannedStartDate);
  const plannedEnd = dayNumber(plannedEndDate);
  const actualStart = dayNumber(actualStartDate);
  const actualEnd = dayNumber(actualEndDate);
  const today = todayNumber();
  const endSlipped = plannedEnd !== null && actualEnd !== null && actualEnd > plannedEnd;

  if (pmsStatus === "ON_HOLD") {
    return { status: MAIN_STATUS.ON_HOLD, subStatus: null };
  }

  if (pmsStatus === "COMPLETED") {
    return {
      status: MAIN_STATUS.COMPLETED,
      subStatus: endSlipped ? SUB_STATUS.DELAYED : SUB_STATUS.ON_TIME,
    };
  }

  const startedLate =
    plannedStart !== null &&
    (actualStart !== null ? actualStart > plannedStart : today > plannedStart);
  const overdue = plannedEnd !== null && today > plannedEnd;

  return {
    status: MAIN_STATUS.IN_PROGRESS,
    subStatus: startedLate || overdue || endSlipped ? SUB_STATUS.DELAYED : SUB_STATUS.ON_TIME,
  };
}

// Classifies straight from a PMS project object; null when PMS data is missing
function classifyPmsProject(pmsProject) {
  if (!pmsProject) return null;
  return classifyProject({
    rawStatus: pmsProject.status,
    plannedStartDate: pmsProject.planned_start_date,
    plannedEndDate: pmsProject.planned_end_date,
    actualStartDate: pmsProject.actual_start_date,
    actualEndDate: pmsProject.actual_end_date,
  });
}

const HOURS_PER_TASK_DAY = 8;

// Pending task hours: 8h per calendar day a not-completed task spans; a member's overlapping days count once
function pendingTaskHours(tasks) {
  const daysByMember = new Map();
  let otherDays = 0;
  for (const t of tasks || []) {
    if (normalizeTaskStatus(t.status) === "completed") continue;
    const start = dayNumber(t.planned_start_date) ?? dayNumber(t.planned_end_date);
    const end = dayNumber(t.planned_end_date) ?? start;
    if (start === null) {
      otherDays += 1;
      continue;
    }
    const from = Math.min(start, end);
    const to = Math.max(start, end);
    const member = t.pms_emp_id ?? t.emp_id ?? null;
    if (!member) {
      otherDays += to - from + 1;
      continue;
    }
    if (!daysByMember.has(member)) daysByMember.set(member, new Set());
    const days = daysByMember.get(member);
    for (let d = from; d <= to; d += 1) days.add(d);
  }
  let totalDays = otherDays;
  for (const days of daysByMember.values()) totalDays += days.size;
  return totalDays * HOURS_PER_TASK_DAY;
}

// red: utilized > allocated; amber: utilized + pending > allocated; green otherwise
function hoursHealth(allocated, utilized, pending) {
  const a = Number(allocated) || 0;
  const u = Number(utilized) || 0;
  if (u > a) return "red";
  if (u + (Number(pending) || 0) > a) return "amber";
  return "green";
}

// Member status for Task Allocation: Completed when nothing is pending, else In Progress; Delayed when hours overrun
function memberTaskStatus({ tasks, pending, allocHours, loggedHours, pendingHours }) {
  if (!tasks) return { status: "No Tasks", subStatus: null };
  const alloc = Number(allocHours) || 0;
  const logged = Number(loggedHours) || 0;
  if (!pending) {
    return {
      status: MAIN_STATUS.COMPLETED,
      subStatus: logged > alloc ? SUB_STATUS.DELAYED : SUB_STATUS.ON_TIME,
    };
  }
  return {
    status: MAIN_STATUS.IN_PROGRESS,
    subStatus: logged + (Number(pendingHours) || 0) > alloc ? SUB_STATUS.DELAYED : SUB_STATUS.ON_TIME,
  };
}

function healthBucketKey(classification) {
  if (!classification) return null;
  const bucket = HEALTH_BUCKETS.find(
    (b) => b.status === classification.status && b.sub_status === classification.subStatus,
  );
  return bucket ? bucket.key : null;
}

module.exports = {
  MAIN_STATUS,
  SUB_STATUS,
  HEALTH_BUCKETS,
  normalizeTaskStatus,
  classifyProject,
  classifyPmsProject,
  healthBucketKey,
  pendingTaskHours,
  hoursHealth,
  memberTaskStatus,
};