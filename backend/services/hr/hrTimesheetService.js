// services/hr/hrTimesheetService.js
//
// Project labour costing from manually recorded attendance. Worked hours are
// posted against the selected project/site or split across active assignments.

import { recalcProjectCost, computeTimesheetCost } from "../costingService.js";
import { toYmd } from "./hrDates.js";
import { costingHourlyRate } from "./hrPayrollEngine.js";

const num = (v) => Number(v ?? 0);
const r2 = (v) => Math.round((v + Number.EPSILON) * 100) / 100;

/** Salary row in force on a date from a list sorted by effective_from DESC. */
export function salaryOn(salaries, ymd) {
    return salaries.find((s) => toYmd(s.effective_from) <= ymd) ?? null;
}

/**
 * Rewrites the auto timesheets of one employee-day.
 * @param {object} i
 * @param {object} i.att  the attendance row just written (worked_minutes, present_fraction, overtime_minutes, project_id, site_id?)
 * @param {boolean} i.otApproved overtime on that day is approved, so its hours are costed at the OT rate
 * @returns {Promise<number[]>} project ids touched (inserted, updated or removed) so the caller can recalc costs
 */
export async function syncEmployeeDay(client, { companyId, employeeId, date, att, otApproved, salary, settings, assignments, siteId = null }) {
    if (!settings.timesheet_auto_post) return [];

    const existing = await client.query(
        `SELECT timesheet_id, project_id FROM hr_timesheets
          WHERE company_id = $1 AND employee_id = $2 AND work_date = $3 AND source = 'auto'`,
        [companyId, employeeId, date]);
    const touched = new Set(existing.rows.map((r) => r.project_id));

    const worked = num(att.worked_minutes) / 60;
    const qualifies = salary && (num(att.present_fraction) > 0 || num(att.overtime_minutes) > 0) && worked > 0;

    let targets = [];
    if (qualifies) {
        if (att.project_id) targets = [{ project_id: att.project_id, site_id: siteId ?? att.site_id ?? null, share: 1 }];
        else {
            const active = assignments.filter((a) => toYmd(a.start_date) <= date && (!a.end_date || toYmd(a.end_date) >= date));
            const total = active.reduce((t, a) => t + num(a.allocation_percent), 0);
            targets = active.map((a) => ({ project_id: a.project_id, site_id: a.site_id, share: num(a.allocation_percent) / total }));
        }
    }

    const keep = new Set();
    if (targets.length) {
        const otHours = otApproved ? num(att.overtime_minutes) / 60 : 0;
        const regularHours = Math.max(0, worked - (otApproved ? otHours : 0));
        const rate = costingHourlyRate(salary, settings);
        const otRate = r2(rate * num(settings.ot_multiplier));
        const status = settings.timesheet_auto_approve ? "approved" : "draft";
        for (const t of targets) {
            const reg = r2(regularHours * t.share);
            const ot = r2(otHours * t.share);
            const cost = computeTimesheetCost({ regular_hours: reg, overtime_hours: ot, rate_per_hour: rate, ot_rate_per_hour: otRate });
            await client.query(
                `INSERT INTO hr_timesheets
                   (company_id, employee_id, project_id, site_id, work_date, regular_hours, overtime_hours, rate_per_hour, ot_rate_per_hour,
                    total_cost, status, source, approved_at)
                 VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11::varchar,'auto', CASE WHEN $11::varchar = 'approved' THEN CURRENT_TIMESTAMP END)
                 ON CONFLICT (company_id, employee_id, project_id, work_date) DO UPDATE
                    SET site_id = EXCLUDED.site_id, regular_hours = EXCLUDED.regular_hours, overtime_hours = EXCLUDED.overtime_hours,
                        rate_per_hour = EXCLUDED.rate_per_hour, ot_rate_per_hour = EXCLUDED.ot_rate_per_hour,
                        total_cost = EXCLUDED.total_cost, status = EXCLUDED.status,
                        approved_at = CASE WHEN EXCLUDED.status = 'approved' THEN CURRENT_TIMESTAMP END,
                        updated_at = CURRENT_TIMESTAMP
                  WHERE hr_timesheets.source = 'auto'`,
                [companyId, employeeId, t.project_id, t.site_id ?? null, date, reg, ot, rate, otRate, cost, status]);
            keep.add(t.project_id);
            touched.add(t.project_id);
        }
    }

    // anything auto-written for this day that no longer applies
    await client.query(
        `DELETE FROM hr_timesheets
          WHERE company_id = $1 AND employee_id = $2 AND work_date = $3 AND source = 'auto' AND NOT (project_id = ANY($4::int[]))`,
        [companyId, employeeId, date, [...keep]]);
    return [...touched];
}

/** Recalculates labour cost for each project (call once after a batch, inside the same transaction). */
export async function recalcProjects(client, companyId, projectIds) {
    for (const projectId of new Set(projectIds)) {
        const p = await client.query(
            `SELECT 1 FROM tbl_project WHERE project_id = $1 AND company_id = $2 AND is_deleted = FALSE`, [projectId, companyId]);
        if (p.rows.length) await recalcProjectCost(client, { projectId, companyId, category: "labour" });
    }
}
