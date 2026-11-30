// services/hr/hrAttendanceService.js
//
// Attendance is recorded manually, one employee-day at a time. The daily
// processor fills unrecorded dates from the company calendar and approved leave;
// it never replaces manual records or payroll-locked days.

import {
    addDays, eachDay, round2, toYmd, todayIn,
} from "./hrDates.js";
import {
    classifyDay, manualAttendanceValues, overtimeMinutes,
} from "./hrAttendanceEngine.js";
import { boundaryMinutes, getSettings, httpError, loadCalendar, notifyApprovers } from "./hrCommon.js";
import { countLeaveDays, leaveYearOf } from "./hrLeaveEngine.js";
import { postLedger } from "./hrLeaveService.js";
import { recalcProjects, salaryOn, syncEmployeeDay } from "./hrTimesheetService.js";

const num = (v) => Number(v ?? 0);

export async function assertNotLocked(client, companyId, employeeId, date) {
    const r = await client.query(
        `SELECT 1 FROM hr_attendance WHERE company_id = $1 AND employee_id = $2 AND attendance_date = $3 AND is_locked = TRUE`, [companyId, employeeId, date]);
    if (r.rows.length) throw httpError(409, `Attendance for ${date} is locked by an approved payroll run; use a payroll adjustment instead`);
}

// ---------------------------------------------------------------------------
// The engine runner
// ---------------------------------------------------------------------------

/**
 * Classifies attendance for the dates from..to (YYYY-MM-DD, inclusive).
 * Runs inside the caller's transaction.
 * @returns {{processed:number, skippedLocked:number, skippedManual:number, projects:number[]}}
 */
export async function processAttendance(client, { companyId, employeeIds = null, from, to }) {
    const settings = await getSettings(client, companyId);
    const bMin = boundaryMinutes(settings);
    const today = todayIn(settings.timezone, bMin);
    const summary = { processed: 0, skippedLocked: 0, skippedManual: 0, projects: [] };
    if (from > to) return summary;

    const emps = (await client.query(
        `SELECT e.employee_id, e.joining_date, e.exit_date, e.branch_id, e.shift_id, e.work_location_id
           FROM hr_employees e
          WHERE e.company_id = $1 AND e.is_deleted = FALSE AND e.joining_date <= $3
            AND (e.exit_date IS NULL OR e.exit_date >= $2)
            AND ($4::int[] IS NULL OR e.employee_id = ANY($4))`,
        [companyId, from, to, employeeIds])).rows;
    if (!emps.length) return summary;
    const ids = emps.map((e) => e.employee_id);

    const cal = await loadCalendar(client, companyId, from, to, settings);

    // approved leave counted per date
    const leaveRows = (await client.query(
        `SELECT l.leave_id, l.employee_id, l.leave_type_id, l.start_date, l.end_date, l.is_half_day, t.is_paid, t.count_weekoffs
           FROM hr_leave_requests l JOIN hr_leave_types t ON t.leave_type_id = l.leave_type_id
          WHERE l.company_id = $1 AND l.employee_id = ANY($2) AND l.status = 'approved' AND l.start_date <= $4 AND l.end_date >= $3`,
        [companyId, ids, from, to])).rows;
    const branchOf = new Map(emps.map((e) => [e.employee_id, e.branch_id]));
    const leaveMap = new Map();
    for (const l of leaveRows) {
        const { dates } = countLeaveDays({
            start: toYmd(l.start_date), end: toYmd(l.end_date), isHalf: l.is_half_day, countWeekoffs: l.count_weekoffs,
            isOffDay: (d) => cal.isOffDay(d, branchOf.get(l.employee_id)),
        });
        for (const d of dates) {
            const k = `${l.employee_id}|${d.date}`;
            const prev = leaveMap.get(k);
            leaveMap.set(k, prev
                ? { ...prev, fraction: Math.min(1, prev.fraction + d.fraction), isPaid: prev.isPaid && l.is_paid }
                : { fraction: d.fraction, isPaid: l.is_paid, leaveTypeId: l.leave_type_id, leaveId: l.leave_id });
        }
    }

    const existingRows = (await client.query(
        `SELECT employee_id, attendance_date, source, is_locked, worked_minutes, first_in, last_out FROM hr_attendance
          WHERE company_id = $1 AND employee_id = ANY($2) AND attendance_date BETWEEN $3 AND $4`, [companyId, ids, from, to])).rows;
    const existing = new Map(existingRows.map((r) => [`${r.employee_id}|${toYmd(r.attendance_date)}`, r]));

    const salaryRows = settings.timesheet_auto_post
        ? (await client.query(
            `SELECT * FROM hr_employee_salary WHERE company_id = $1 AND employee_id = ANY($2) AND effective_from <= $3 ORDER BY effective_from DESC`,
            [companyId, ids, to])).rows : [];
    const salariesBy = new Map();
    for (const s of salaryRows) { if (!salariesBy.has(s.employee_id)) salariesBy.set(s.employee_id, []); salariesBy.get(s.employee_id).push(s); }
    const assignRows = settings.timesheet_auto_post
        ? (await client.query(
            `SELECT * FROM hr_project_assignments WHERE company_id = $1 AND employee_id = ANY($2) AND is_active = TRUE
                AND start_date <= $4 AND (end_date IS NULL OR end_date >= $3)`, [companyId, ids, from, to])).rows : [];
    const assignBy = new Map();
    for (const a of assignRows) { if (!assignBy.has(a.employee_id)) assignBy.set(a.employee_id, []); assignBy.get(a.employee_id).push(a); }

    const compOff = settings.offday_work_policy === "comp_off"
        ? (await client.query(`SELECT leave_type_id FROM hr_leave_types WHERE company_id = $1 AND is_comp_off = TRUE AND is_active = TRUE ORDER BY leave_type_id LIMIT 1`, [companyId])).rows[0]
        : null;

    const finalBefore = addDays(today, -Number(settings.attendance_recompute_days));
    const projects = new Set();

    for (const emp of emps) {
        const joining = toYmd(emp.joining_date);
        const exit = emp.exit_date ? toYmd(emp.exit_date) : null;
        const start = joining > from ? joining : from;
        const end = exit && exit < to ? exit : to;
        for (const date of eachDay(start, end)) {
            const key = `${emp.employee_id}|${date}`;
            const ex = existing.get(key);
            if (ex?.is_locked) { summary.skippedLocked++; continue; }
            if (ex?.source === "manual") { summary.skippedManual++; continue; }
            if (ex && (ex.first_in || ex.last_out || num(ex.worked_minutes) > 0)) continue;

            const row = classifyDay({
                dayType: cal.dayType(date, emp.branch_id), leave: leaveMap.get(key) ?? null,
            });
            const leave = leaveMap.get(key) ?? null;
            const saved = (await client.query(
                `INSERT INTO hr_attendance
                   (company_id, employee_id, attendance_date, day_type, status, shift_id, first_in, last_out, worked_minutes, late_minutes,
                    early_out_minutes, overtime_minutes, is_late, is_missed_punch, present_fraction, leave_fraction, paid_fraction,
                    leave_type_id, leave_id, work_location_id, project_id, site_id, geofence_flag, source, is_final, remarks, processed_at)
                 VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,'auto',$24,$25,CURRENT_TIMESTAMP)
                 ON CONFLICT (company_id, employee_id, attendance_date) DO UPDATE SET
                    day_type = EXCLUDED.day_type, status = EXCLUDED.status, shift_id = EXCLUDED.shift_id, first_in = EXCLUDED.first_in,
                    last_out = EXCLUDED.last_out, worked_minutes = EXCLUDED.worked_minutes, late_minutes = EXCLUDED.late_minutes,
                    early_out_minutes = EXCLUDED.early_out_minutes, overtime_minutes = EXCLUDED.overtime_minutes, is_late = EXCLUDED.is_late,
                    is_missed_punch = EXCLUDED.is_missed_punch, present_fraction = EXCLUDED.present_fraction,
                    leave_fraction = EXCLUDED.leave_fraction, paid_fraction = EXCLUDED.paid_fraction, leave_type_id = EXCLUDED.leave_type_id,
                    leave_id = EXCLUDED.leave_id, work_location_id = EXCLUDED.work_location_id, project_id = EXCLUDED.project_id,
                    site_id = EXCLUDED.site_id,
                    geofence_flag = EXCLUDED.geofence_flag, source = 'auto', is_final = EXCLUDED.is_final, remarks = EXCLUDED.remarks,
                    processed_at = CURRENT_TIMESTAMP
                  WHERE hr_attendance.is_locked = FALSE
                 RETURNING *`,
                [companyId, emp.employee_id, date, cal.dayType(date, emp.branch_id), row.status, emp.shift_id ?? null, null, null,
                    row.worked_minutes, row.late_minutes, row.early_out_minutes, row.overtime_minutes, row.is_late, row.is_missed_punch,
                    row.present_fraction, row.leave_fraction, row.paid_fraction, leave?.leaveTypeId ?? null, leave?.leaveId ?? null,
                    emp.work_location_id ?? null, null, null, false, date < finalBefore, row.remarks])).rows[0];
            if (!saved) { summary.skippedLocked++; continue; }
            summary.processed++;

            const otStatus = await syncOvertime(client, { companyId, employeeId: emp.employee_id, date, row, dayType: saved.day_type, settings });
            if (compOff && saved.day_type !== "working" && row.worked_minutes >= num(settings.half_day_min_hours) * 60 && !row.is_missed_punch) {
                const credit = row.worked_minutes >= num(settings.full_day_min_hours) * 60 ? 1 : 0.5;
                await postLedger(client, {
                    companyId, employeeId: emp.employee_id, leaveTypeId: compOff.leave_type_id,
                    year: leaveYearOf(date, Number(settings.leave_year_start_month)), entryType: "comp_off", days: credit,
                    entryKey: `compoff:${emp.employee_id}:${date}`, remarks: `Worked on ${saved.day_type === "holiday" ? "a holiday" : "a weekly off"}, ${date}`,
                });
            }
            const touched = await syncEmployeeDay(client, {
                companyId, employeeId: emp.employee_id, date, att: saved, otApproved: otStatus === "approved",
                salary: salaryOn(salariesBy.get(emp.employee_id) ?? [], date), settings,
                assignments: assignBy.get(emp.employee_id) ?? [], siteId: null,
            });
            touched.forEach((p) => projects.add(p));
        }
    }

    await recalcProjects(client, companyId, [...projects]);
    summary.projects = [...projects];
    return summary;
}

/** Keeps the auto overtime row of a day in step with the attendance row; returns its status (or null). */
async function syncOvertime(client, { companyId, employeeId, date, row, dayType, settings }) {
    const cur = (await client.query(
        `SELECT overtime_id, status, source, payroll_id FROM hr_overtime WHERE company_id = $1 AND employee_id = $2 AND work_date = $3`,
        [companyId, employeeId, date])).rows[0];
    if (cur?.payroll_id) return cur.status;                      // already paid out, never rewritten
    if (cur && cur.source === "manual") return cur.status;       // a manual entry is HR's decision

    const minutes = row.overtime_minutes;
    if (minutes <= 0) {
        if (cur) await client.query(`DELETE FROM hr_overtime WHERE overtime_id = $1`, [cur.overtime_id]);
        return null;
    }
    if (cur?.status === "rejected") return "rejected";           // a rejected auto OT is not revived by reprocessing
    const status = settings.ot_auto_approve ? "approved" : (cur?.status === "approved" ? "approved" : "pending");
    await client.query(
        `INSERT INTO hr_overtime (company_id, employee_id, work_date, minutes, hours, multiplier, day_type, status, source)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'auto')
         ON CONFLICT (company_id, employee_id, work_date) DO UPDATE
            SET minutes = EXCLUDED.minutes, hours = EXCLUDED.hours, multiplier = EXCLUDED.multiplier, day_type = EXCLUDED.day_type,
                status = EXCLUDED.status, updated_at = CURRENT_TIMESTAMP`,
        [companyId, employeeId, date, minutes, round2(minutes / 60), settings.ot_multiplier, dayType, status]);
    if (status === "pending") {
        await notifyApprovers(client, {
            companyId, employeeId, permission: "hr_overtime:approve", category: "overtime", severity: "action",
            title: "Overtime awaiting approval", body: `${round2(minutes / 60)} h on ${date}`, refType: "overtime", refId: employeeId,
            dedupeKey: `ot:${employeeId}:${date}`,
        });
    }
    return status;
}

async function syncCompOffCredit(client, { companyId, employeeId, date, days, settings }) {
    const key = `compoff:${employeeId}:${date}`;
    const ledger = (await client.query(
        `SELECT COALESCE(SUM(days), 0) AS credited, COUNT(*)::int AS entries,
                MIN(leave_type_id) AS leave_type_id, MIN(leave_year) AS leave_year
           FROM hr_leave_ledger
          WHERE company_id = $1 AND employee_id = $2 AND entry_type = 'comp_off'
            AND (entry_key = $3 OR entry_key LIKE $4)`,
        [companyId, employeeId, key, `${key}:adjustment:%`])).rows[0];
    const delta = round2(Number(days) - Number(ledger.credited));
    if (Math.abs(delta) < 0.01) return;

    let leaveTypeId = ledger.leave_type_id;
    if (leaveTypeId == null) {
        leaveTypeId = (await client.query(
            `SELECT leave_type_id FROM hr_leave_types WHERE company_id = $1 AND is_comp_off = TRUE AND is_active = TRUE ORDER BY leave_type_id LIMIT 1`,
            [companyId])).rows[0]?.leave_type_id;
    }
    if (leaveTypeId == null) return;

    const entryKey = Number(ledger.entries) === 0 ? key : `${key}:adjustment:${ledger.entries}`;
    await postLedger(client, {
        companyId, employeeId, leaveTypeId,
        year: ledger.leave_year ?? leaveYearOf(date, Number(settings.leave_year_start_month)),
        entryType: "comp_off", days: delta, entryKey,
        remarks: delta > 0 ? `Manual attendance comp-off for ${date}` : `Comp-off correction for manual attendance on ${date}`,
    });
}

/** Records one employee-day manually; a project/site entry also posts labour costing. */
export async function setManualAttendance(client, {
    companyId, employeeId, date, status, remarks, userId, workedHours = 0, projectId = null, siteId = null,
    requireWorker = false, recalculateCosts = true,
}) {
    const settings = await getSettings(client, companyId);
    let values;
    try {
        values = manualAttendanceValues({ status, workedHours, remarks, settings });
    } catch (error) {
        if (!(error instanceof RangeError)) throw error;
        throw httpError(400, error.message);
    }
    const emp = (await client.query(
        `SELECT employee_id, joining_date, exit_date, branch_id, shift_id, employee_category, status
           FROM hr_employees WHERE company_id = $1 AND employee_id = $2 AND is_deleted = FALSE`,
        [companyId, employeeId])).rows[0];
    if (!emp) throw httpError(404, "Employee not found");
    if (emp.status === "exited") throw httpError(409, "Employee has exited");
    if (requireWorker && emp.employee_category !== "worker") throw httpError(400, "Labour attendance is only available for worker employees");
    if (date < toYmd(emp.joining_date) || (emp.exit_date && date > toYmd(emp.exit_date))) throw httpError(400, "Date is outside the employment period");
    const cal = await loadCalendar(client, companyId, date, date, settings);
    const dayType = cal.dayType(date, emp.branch_id);
    if (siteId != null && projectId == null) throw httpError(400, "site_id requires project_id");
    if (projectId != null) {
        const project = await client.query(
            `SELECT project_id FROM tbl_project WHERE company_id = $1 AND project_id = $2 AND is_deleted = FALSE`,
            [companyId, projectId]);
        if (!project.rows.length) throw httpError(404, "Project not found");
        if (siteId != null) {
            const site = await client.query(
                `SELECT s.site_id FROM tbl_project_sites s
                   JOIN tbl_project p ON p.project_id = s.project_id
                  WHERE p.company_id = $1 AND p.project_id = $2 AND p.is_deleted = FALSE AND s.site_id = $3
                    AND s.is_deleted = FALSE AND s.status = 'active' AND (s.company_id IS NULL OR s.company_id = $1)`,
                [companyId, projectId, siteId]);
            if (!site.rows.length) throw httpError(400, "Site must be active and belong to the selected project");
        }
    }
    const leave = await client.query(
        `SELECT 1 FROM hr_leave_requests WHERE company_id = $1 AND employee_id = $2 AND status = 'approved'
            AND start_date <= $3 AND end_date >= $3 LIMIT 1`, [companyId, employeeId, date]);
    if (leave.rows.length) throw httpError(409, "Approved leave already covers this date; cancel or correct the leave before changing attendance");
    await assertNotLocked(client, companyId, employeeId, date);

    const { fraction, workedMinutes, note } = values;
    const overtime = overtimeMinutes(workedMinutes, settings, { offDay: dayType !== "working" });
    const r = await client.query(
        `INSERT INTO hr_attendance
           (company_id, employee_id, attendance_date, day_type, status, shift_id, worked_minutes, overtime_minutes,
            present_fraction, paid_fraction, project_id, site_id, source, is_final, remarks, updated_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$9,$10,$11,'manual',TRUE,$12,$13)
         ON CONFLICT (company_id, employee_id, attendance_date) DO UPDATE
            SET day_type = EXCLUDED.day_type, status = EXCLUDED.status, worked_minutes = EXCLUDED.worked_minutes,
                overtime_minutes = EXCLUDED.overtime_minutes, present_fraction = EXCLUDED.present_fraction, paid_fraction = EXCLUDED.paid_fraction,
                first_in = NULL, last_out = NULL, late_minutes = 0, early_out_minutes = 0, is_late = FALSE, is_missed_punch = FALSE,
                leave_fraction = 0, leave_type_id = NULL, leave_id = NULL, work_location_id = NULL, geofence_flag = FALSE,
                source = 'manual', is_final = TRUE, remarks = EXCLUDED.remarks,
                project_id = EXCLUDED.project_id, site_id = EXCLUDED.site_id,
                updated_by = EXCLUDED.updated_by, processed_at = CURRENT_TIMESTAMP
          WHERE hr_attendance.is_locked = FALSE RETURNING *`,
        [companyId, employeeId, date, dayType, values.status, emp.shift_id, workedMinutes, overtime, fraction, projectId, siteId, note, userId]);
    if (!r.rows.length) throw httpError(409, `Attendance for ${date} is locked by an approved payroll run`);
    const attendance = r.rows[0];
    const otStatus = await syncOvertime(client, { companyId, employeeId, date, row: attendance, dayType, settings });

    const compOffDays = dayType !== "working" && settings.offday_work_policy === "comp_off" &&
        workedMinutes >= Number(settings.half_day_min_hours) * 60
        ? (workedMinutes >= Number(settings.full_day_min_hours) * 60 ? 1 : 0.5)
        : 0;
    await syncCompOffCredit(client, { companyId, employeeId, date, days: compOffDays, settings });

    const salaries = settings.timesheet_auto_post
        ? (await client.query(
            `SELECT * FROM hr_employee_salary WHERE company_id = $1 AND employee_id = $2 AND effective_from <= $3 ORDER BY effective_from DESC`,
            [companyId, employeeId, date])).rows : [];
    const assignments = settings.timesheet_auto_post
        ? (await client.query(
            `SELECT * FROM hr_project_assignments WHERE company_id = $1 AND employee_id = $2 AND is_active = TRUE
                AND start_date <= $3 AND (end_date IS NULL OR end_date >= $3)`, [companyId, employeeId, date])).rows : [];
    const projects = await syncEmployeeDay(client, {
        companyId, employeeId, date, att: attendance, otApproved: otStatus === "approved",
        salary: salaryOn(salaries, date), settings, assignments, siteId,
    });
    if (recalculateCosts) await recalcProjects(client, companyId, projects);
    return attendance;
}

/** Removes a manual override, then restores calendar/leave-based attendance. */
export async function clearManualAttendance(client, { companyId, employeeId, date }) {
    await assertNotLocked(client, companyId, employeeId, date);
    const existing = (await client.query(
        `SELECT source FROM hr_attendance WHERE company_id = $1 AND employee_id = $2 AND attendance_date = $3`,
        [companyId, employeeId, date])).rows[0];
    await client.query(
        `DELETE FROM hr_attendance WHERE company_id = $1 AND employee_id = $2 AND attendance_date = $3 AND source = 'manual' AND is_locked = FALSE`,
        [companyId, employeeId, date]);
    if (existing?.source === "manual") {
        await syncCompOffCredit(client, { companyId, employeeId, date, days: 0, settings: await getSettings(client, companyId) });
    }
    return processAttendance(client, { companyId, employeeIds: [employeeId], from: date, to: date });
}

/** Reviews an overtime row and refreshes the day so project costing sees the decision. */
export async function reviewOvertime(client, { companyId, overtimeId, decision, decidedBy, remarks = null }) {
    if (!["approved", "rejected"].includes(decision)) throw httpError(400, "decision must be approved or rejected");
    const ot = (await client.query(`SELECT * FROM hr_overtime WHERE company_id = $1 AND overtime_id = $2 FOR UPDATE`, [companyId, overtimeId])).rows[0];
    if (!ot) throw httpError(404, "Overtime entry not found");
    if (ot.payroll_id) throw httpError(409, "Overtime is already included in a payroll run");
    const r = await client.query(
        `UPDATE hr_overtime SET status = $3, decided_by = $4, decided_at = CURRENT_TIMESTAMP, remarks = COALESCE($5, remarks), updated_at = CURRENT_TIMESTAMP
          WHERE company_id = $1 AND overtime_id = $2 RETURNING *`, [companyId, overtimeId, decision, decidedBy, remarks]);
    const date = toYmd(ot.work_date);
    const attendance = (await client.query(
        `SELECT * FROM hr_attendance WHERE company_id = $1 AND employee_id = $2 AND attendance_date = $3`,
        [companyId, ot.employee_id, date])).rows[0];
    if (attendance?.source === "manual") {
        const settings = await getSettings(client, companyId);
        const salaries = settings.timesheet_auto_post
            ? (await client.query(
                `SELECT * FROM hr_employee_salary WHERE company_id = $1 AND employee_id = $2 AND effective_from <= $3 ORDER BY effective_from DESC`,
                [companyId, ot.employee_id, date])).rows : [];
        const assignments = settings.timesheet_auto_post
            ? (await client.query(
                `SELECT * FROM hr_project_assignments WHERE company_id = $1 AND employee_id = $2 AND is_active = TRUE
                    AND start_date <= $3 AND (end_date IS NULL OR end_date >= $3)`, [companyId, ot.employee_id, date])).rows : [];
        const projects = await syncEmployeeDay(client, {
            companyId, employeeId: ot.employee_id, date, att: attendance, otApproved: decision === "approved",
            salary: salaryOn(salaries, date), settings, assignments, siteId: attendance.site_id,
        });
        await recalcProjects(client, companyId, projects);
    } else {
        await processAttendance(client, { companyId, employeeIds: [ot.employee_id], from: date, to: date });
    }
    return r.rows[0];
}
