function normalizeTaskStatus(rawStatus) {
  const status = String(rawStatus || "").toUpperCase();

  if (status === "COMPLETED") {
    return "completed";
  }
  if (status === "STARTED") {
    return "in_progress";
  }
  return "not_started";
}

const AT_RISK_DAYS = 3;

// Whole-day number for a PMS date ("2026-10-30" or "2026-10-30T00:00:00.000Z" → its calendar
// day), so comparisons ignore time of day and time zones. null when the value isn't a date.
function dayNumber(value) {
  if (!value) return null;
  const match = String(value).match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (match) return Date.UTC(+match[1], +match[2] - 1, +match[3]) / 86400000;
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return null;
  return (
    Date.UTC(date.getFullYear(), date.getMonth(), date.getDate()) / 86400000
  );
}

// The only 2 of PMS's 5 real project status values that we take as-is (exact match, not a
// substring guess) rather than computing. APPROVED/REJECTED/IN_ACTIVE all fall through to our
// own pace logic below.
const PMS_STATUS = {
  COMPLETED: "COMPLETED",
  ON_HOLD: "ON_HOLD",
};

function classifyProject({
  rawStatus,
  plannedStartDate,
  plannedEndDate,
  tasks,
}) {
  const status = String(rawStatus || "")
    .trim()
    .toUpperCase();
  const taskList = Array.isArray(tasks) ? tasks : [];
  const totalTasks = taskList.length;
  const completedTasks = taskList.filter(
    (t) => normalizeTaskStatus(t.status) === "completed",
  ).length;

  const completed = status === PMS_STATUS.COMPLETED;
  const onHold = status === PMS_STATUS.ON_HOLD;
  const pmsTerminal = completed || onHold;

  const now = new Date();
  const today =
    Date.UTC(now.getFullYear(), now.getMonth(), now.getDate()) / 86400000;

  // Planned start: the project's own date, else the earliest planned task start
  let startDay = dayNumber(plannedStartDate);
  if (startDay === null) {
    const taskStarts = taskList
      .map((t) => dayNumber(t.planned_start_date))
      .filter((d) => d !== null);
    startDay = taskStarts.length ? Math.min(...taskStarts) : null;
  }
  const endDay = dayNumber(plannedEndDate);

  const delayed = !pmsTerminal && endDay !== null && endDay < today;

  const atRisk =
    !pmsTerminal &&
    !delayed &&
    endDay !== null &&
    endDay - today <= AT_RISK_DAYS;

  let onTrack;
  if (
    totalTasks > 0 &&
    startDay !== null &&
    endDay !== null &&
    endDay > startDay
  ) {
    const elapsed = Math.min(
      Math.max((today - startDay) / (endDay - startDay), 0),
      1,
    );
    onTrack = completedTasks / totalTasks >= elapsed;
  } else {
    onTrack = status !== "PROGRESS" && !status.includes("PROGRESS");
  }

  return {
    completed,
    onHold,
    delayed,
    atRisk,
    onTrack: !pmsTerminal && !delayed && !atRisk && onTrack,
    inProgress: !pmsTerminal && !delayed && !atRisk && !onTrack,
  };
}

function healthBucketLabel(classification) {
  if (classification.completed) return "Completed";
  if (classification.onHold) return "On Hold";
  if (classification.delayed) return "Delayed";
  if (classification.atRisk) return "At Risk";
  if (classification.onTrack) return "On Track";
  return "In Progress";
}

function distributionBucketLabel(classification) {
  if (classification.completed) return "Completed";
  if (classification.onHold) return "On Hold";
  if (classification.delayed) return "Delayed";
  return "Active";
}

module.exports = {
  normalizeTaskStatus,
  classifyProject,
  healthBucketLabel,
  distributionBucketLabel,
};
