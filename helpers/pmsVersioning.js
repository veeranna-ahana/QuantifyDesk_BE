const { query } = require("../src/config/db");

// Groups PMS's getAllProjects response by project_title, keeping whichever entry for a given
// title is NOT inactive (i.e. the current version) when more than one exists.
function buildPmsLookupsByTitle(pmsProjects) {
  const byTitle = new Map();
  for (const p of pmsProjects) {
    const title = p.project_title || p.title;
    if (!title) continue;
    const isInactive = String(p.status || "").toUpperCase() === "INACTIVE";
    const existing = byTitle.get(title);
    if (!existing) {
      byTitle.set(title, p);
    } else if (
      String(existing.status || "").toUpperCase() === "INACTIVE" &&
      !isInactive
    ) {
      // A later entry for the same title that's NOT inactive is the current version
      byTitle.set(title, p);
    }
  }
  return byTitle;
}

async function resolveCurrentPmsProject(row, pmsByProjectId, pmsByTitle) {
  const byId = pmsByProjectId.get(String(row.project_id));
  const idIsStale =
    !byId || String(byId.status || "").toUpperCase() === "INACTIVE";

  if (!idIsStale || !row.project_title) return byId || null;

  const latest = pmsByTitle.get(row.project_title);
  if (!latest || String(latest.project_id) === String(row.project_id)) {
    // Either nothing newer found, or the "latest" IS this same (stale) id — nothing to do.
    return byId || null;
  }

  try {
    await query(
      `UPDATE project_info SET project_id = ? WHERE project_info_id = ?`,
      [latest.project_id, row.project_info_id],
    );
    console.log(
      `project_info_id=${row.project_info_id} ("${row.project_title}"): PMS project_id ${row.project_id} -> ${latest.project_id} (new version detected)`,
    );
    row.project_id = latest.project_id; // keep the in-memory row in sync for the rest of this request
  } catch (updateErr) {
    // Don't fail the whole list/view/dashboard over this — fall back to showing the stale id's
    // data (same as before this fix) rather than erroring the request.
    console.error(
      `Failed to re-point project_info_id=${row.project_info_id} to new PMS project_id ${latest.project_id}:`,
      updateErr.message,
    );
    return byId || null;
  }

  return latest;
}

module.exports = { buildPmsLookupsByTitle, resolveCurrentPmsProject };
