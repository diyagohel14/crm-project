// services/hr/hrCommon.js
//
// Shared helpers for the HR services: settings, the working calendar,
// notifications and the reporting-line scope. `db` is a pg Pool or PoolClient.

import { dayOfWeek, toYmd, weekdayOccurrence } from "./hrDates.js";

export { httpError } from "../crmService.js";

export async function getSettings(db, companyId) {
    const r = await db.query(`SELECT * FROM hr_settings WHERE company_id = $1`, [companyId]);
    if (!r.rows.length) {
        const err = new Error("HR module is not set up for this company yet. Run scripts/hrmsMigrate.js");
        err.status = 503;
        throw err;
    }
    const s = r.rows[0];
    // pg returns TIME as "09:00:00"; keep HH:MM and numbers as numbers where engines expect them
    for (const k of ["day_boundary_time", "default_shift_start", "default_shift_end", "daily_job_time"]) s[k] = String(s[k]).slice(0, 5);
    return s;
}

export function boundaryMinutes(settings) {
    const [h, m] = String(settings.day_boundary_time ?? "00:00").split(":");
    return Number(h) * 60 + Number(m);
}

/**
 * Working calendar for a date range.
 * dayType(ymd, branchId) -> 'working' | 'weekly_off' | 'holiday'
 */
export async function loadCalendar(db, companyId, from, to, settings) {
    const rows = await db.query(
        `SELECT holiday_date, branch_id FROM holiday_master
          WHERE is_deleted = FALSE AND status = 'active' AND holiday_date BETWEEN $1 AND $2`,
        [from, to]
    );
    const holidays = new Map();
    for (const r of rows.rows) {
        const d = toYmd(r.holiday_date);
        if (!holidays.has(d)) holidays.set(d, new Set());
        holidays.get(d).add(r.branch_id ?? null);
    }
    const weeklyOff = new Set((settings.weekly_off_days ?? []).map(Number));
    const altSat = new Set((settings.alternate_saturday_off_weeks ?? []).map(Number));

    function dayType(ymd, branchId = null) {
        const hs = holidays.get(ymd);
        if (hs && (hs.has(null) || (branchId != null && hs.has(branchId)))) return "holiday";
        const dow = dayOfWeek(ymd);
        if (weeklyOff.has(dow)) return "weekly_off";
        if (dow === 6 && altSat.has(weekdayOccurrence(ymd))) return "weekly_off";
        return "working";
    }
    return { dayType, isOffDay: (ymd, branchId = null) => dayType(ymd, branchId) !== "working" };
}

// ---------------------------------------------------------------------------
// Notifications
// ---------------------------------------------------------------------------

/** Active users who currently hold a permission (user grant, or role grant not denied by a user override). */
export async function usersWithPermission(db, companyId, permissionName) {
    const r = await db.query(
        `SELECT DISTINCT u.user_id
           FROM users u
           JOIN permissions p ON p.permission_name = $2 AND p.company_id = $1 AND p.status = TRUE
          WHERE u.company_id = $1 AND u.status = 'active' AND u.is_deleted = FALSE
            AND COALESCE(
                  (SELECT up.is_allowed FROM user_permissions up
                    WHERE up.user_id = u.user_id AND up.permission_id = p.permission_id AND up.company_id = $1 LIMIT 1),
                  (SELECT rp.is_allowed FROM role_permissions rp
                    WHERE rp.role_id = u.role_id AND rp.permission_id = p.permission_id AND rp.company_id = $1 LIMIT 1),
                  FALSE)`,
        [companyId, permissionName]
    );
    return r.rows.map((x) => x.user_id);
}

/** Linked user of an employee's reporting manager, if any. */
export async function managerUserId(db, companyId, employeeId) {
    const r = await db.query(
        `SELECT m.user_id FROM hr_employees e JOIN hr_employees m ON m.employee_id = e.reporting_manager_id
          WHERE e.company_id = $1 AND e.employee_id = $2 AND m.is_deleted = FALSE`,
        [companyId, employeeId]
    );
    return r.rows[0]?.user_id ?? null;
}

/**
 * Inserts a notification per user. `dedupeKey` makes it fire once per user
 * (the same alert from tomorrow's run is silently ignored).
 */
export async function notify(db, { companyId, userIds, category, severity = "info", title, body = null, refType = null, refId = null, dedupeKey = null }) {
    const uniq = [...new Set((userIds ?? []).filter((u) => Number.isInteger(u)))];
    for (const userId of uniq) {
        await db.query(
            `INSERT INTO hr_notifications (company_id, user_id, category, severity, title, body, ref_type, ref_id, dedupe_key)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
             ON CONFLICT (company_id, user_id, dedupe_key) WHERE dedupe_key IS NOT NULL DO NOTHING`,
            [companyId, userId, category, severity, title, body, refType, refId, dedupeKey]
        );
    }
    return uniq.length;
}

/** Notifies the employee's manager and everyone holding `permission`. */
export async function notifyApprovers(db, { companyId, employeeId, permission, ...rest }) {
    // sequential: `db` may be a single transaction client
    const holders = await usersWithPermission(db, companyId, permission);
    const mgr = employeeId ? await managerUserId(db, companyId, employeeId) : null;
    return notify(db, { companyId, userIds: [...holders, mgr], ...rest });
}

// ---------------------------------------------------------------------------
// Visibility scope: reporting line
// ---------------------------------------------------------------------------

/** The employee plus everyone below them in the reporting tree. */
export async function reportingTree(db, companyId, employeeId) {
    const r = await db.query(
        `WITH RECURSIVE tree AS (
            SELECT employee_id FROM hr_employees WHERE company_id = $1 AND employee_id = $2
            UNION
            SELECT e.employee_id FROM hr_employees e JOIN tree t ON e.reporting_manager_id = t.employee_id
             WHERE e.company_id = $1 AND e.is_deleted = FALSE
         ) SELECT employee_id FROM tree`,
        [companyId, employeeId]
    );
    return r.rows.map((x) => x.employee_id);
}

/** "firstName lastName" SQL fragment for an hr_employees alias. */
export const fullName = (alias = "e") => `NULLIF(TRIM(CONCAT_WS(' ', ${alias}.first_name, ${alias}.last_name)), '')`;

export function clampInt(v, def, min, max) {
    const x = parseInt(v, 10);
    return Number.isFinite(x) ? Math.min(Math.max(x, min), max) : def;
}
