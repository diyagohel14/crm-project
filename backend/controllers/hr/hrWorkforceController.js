// controllers/hr/hrWorkforceController.js
//
// Day-to-day workforce: manual attendance, overtime, leave and balances,
// project labour, plus the employee self-service endpoints.

import { httpError } from "../../services/crmService.js";
import { addDays, isYmd, todayIn, toYmd } from "../../services/hr/hrDates.js";
import { boundaryMinutes, getSettings } from "../../services/hr/hrCommon.js";
import {
    clearManualAttendance, processAttendance, reviewOvertime, setManualAttendance,
} from "../../services/hr/hrAttendanceService.js";
import { adjustBalance, applyLeave, cancelLeave, decideLeave } from "../../services/hr/hrLeaveService.js";
import { leaveYearOf } from "../../services/hr/hrLeaveEngine.js";
import { getEmployee } from "../../services/hr/hrEmployeeService.js";
import { created, hr, paging, positiveInt } from "../../services/hr/hrContext.js";
import { recalcProjectCost } from "../../services/costingService.js";

const MAX_RANGE_DAYS = 93;

async function today(c) {
    const s = await getSettings(c.pool, c.companyId);
    return todayIn(s.timezone, boundaryMinutes(s));
}

function dateRange(query, defFrom, defTo) {
    const from = query.from ?? defFrom;
    const to = query.to ?? defTo;
    if (!isYmd(from) || !isYmd(to)) throw httpError(400, "from and to must be dates as YYYY-MM-DD");
    if (to < from) throw httpError(400, "to cannot be before from");
    if (Math.round((new Date(`${to}T00:00:00Z`) - new Date(`${from}T00:00:00Z`)) / 86400000) > MAX_RANGE_DAYS) {
        throw httpError(400, `The range can be at most ${MAX_RANGE_DAYS} days`);
    }
    return { from, to };
}

const NAME = `NULLIF(TRIM(CONCAT_WS(' ', e.first_name, e.last_name)), '')`;

// ---------------------------------------------------------------------------
// Attendance
// ---------------------------------------------------------------------------

export const listAttendance = hr(async (c) => {
    const t = await today(c);
    const { from, to } = dateRange(c.query, `${t.slice(0, 8)}01`, t);
    const scope = await c.scope();
    const params = [c.companyId, from, to];
    const where = ["a.company_id = $1", "a.attendance_date BETWEEN $2 AND $3"];
    if (scope) { params.push(scope); where.push(`a.employee_id = ANY($${params.length}::int[])`); }
    if (c.query.employee_id) { params.push(positiveInt(c.query.employee_id, "employee_id")); where.push(`a.employee_id = $${params.length}`); }
    if (c.query.status) { params.push(c.query.status); where.push(`a.status = $${params.length}`); }
    if (c.query.project_id) { params.push(positiveInt(c.query.project_id, "project_id")); where.push(`a.project_id = $${params.length}`); }
    if (c.query.site_id) { params.push(positiveInt(c.query.site_id, "site_id")); where.push(`a.site_id = $${params.length}`); }
    if (c.query.department_id) { params.push(positiveInt(c.query.department_id, "department_id")); where.push(`e.department_id = $${params.length}`); }
    if (c.query.employee_category) {
        if (!["management", "staff", "worker"].includes(c.query.employee_category)) throw httpError(400, "employee_category must be management, staff or worker");
        params.push(c.query.employee_category);
        where.push(`e.employee_category = $${params.length}`);
    }
    const { limit, offset } = paging(c.query, 500);
    params.push(limit, offset);
    const r = await c.pool.query(
        `SELECT a.*, ${NAME} AS employee_name, e.employee_code, COUNT(*) OVER()::int AS total_count
           FROM hr_attendance a JOIN hr_employees e ON e.employee_id = a.employee_id
          WHERE ${where.join(" AND ")} ORDER BY a.attendance_date DESC, e.employee_code LIMIT $${params.length - 1} OFFSET $${params.length}`, params);
    return { attendance: r.rows.map(({ total_count, ...x }) => x), total: r.rows[0]?.total_count ?? 0, limit, offset, from, to };
});

/** One row per employee for a date range: days present / absent / leave / late, hours, overtime. */
export const attendanceSummary = hr(async (c) => {
    const t = await today(c);
    const { from, to } = dateRange(c.query, `${t.slice(0, 8)}01`, addDays(t, -1));
    const scope = await c.scope();
    const params = [c.companyId, from, to];
    let scopeSql = "";
    if (scope) { params.push(scope); scopeSql = `AND e.employee_id = ANY($${params.length}::int[])`; }
    const r = await c.pool.query(
        `SELECT e.employee_id, e.employee_code, ${NAME} AS employee_name,
                COALESCE(SUM(a.present_fraction), 0)::numeric(6,2) AS present_days,
                COALESCE(SUM(a.leave_fraction), 0)::numeric(6,2) AS leave_days,
                COUNT(*) FILTER (WHERE a.day_type = 'working' AND a.paid_fraction = 0)::int AS absent_days,
                COUNT(*) FILTER (WHERE a.is_late)::int AS late_marks,
                COUNT(*) FILTER (WHERE a.source = 'manual')::int AS manually_entered_days,
                (COALESCE(SUM(a.worked_minutes), 0) / 60.0)::numeric(8,2) AS worked_hours,
                (COALESCE(SUM(a.overtime_minutes), 0) / 60.0)::numeric(8,2) AS overtime_hours
           FROM hr_employees e LEFT JOIN hr_attendance a ON a.company_id = e.company_id AND a.employee_id = e.employee_id AND a.attendance_date BETWEEN $2 AND $3
          WHERE e.company_id = $1 AND e.is_deleted = FALSE AND e.joining_date <= $3 AND (e.exit_date IS NULL OR e.exit_date >= $2) ${scopeSql}
          GROUP BY e.employee_id ORDER BY e.employee_code`, params);
    return { summary: r.rows, from, to };
});

/** Rebuilds unmarked attendance from the calendar and approved leave. */
export const reprocessAttendance = hr(async (c) => {
    const { from, to } = dateRange({ from: c.body.from, to: c.body.to }, undefined, undefined);
    const employeeIds = Array.isArray(c.body.employee_ids) ? c.body.employee_ids.map((x) => positiveInt(x, "employee_ids")) : null;
    const r = await c.tx(async (client) => {
        const out = await processAttendance(client, { companyId: c.companyId, employeeIds, from, to });
        await c.audit(client, { page: "Attendance", table: "hr_attendance", id: 0, action: "REPROCESS", description: `Attendance reprocessed ${from}..${to}`, value: out });
        return out;
    });
    return { result: r };
});

export const markAttendance = hr(async (c) => {
    const empId = positiveInt(c.body.employee_id, "employee_id");
    await c.assertVisible(empId);
    if (!isYmd(c.body.date)) throw httpError(400, "date must be YYYY-MM-DD");
    return c.tx(async (client) => {
        const row = await setManualAttendance(client, {
            companyId: c.companyId, employeeId: empId, date: c.body.date, status: c.body.status,
            remarks: c.body.remarks, workedHours: c.body.worked_hours ?? 0,
            projectId: c.body.project_id == null ? null : positiveInt(c.body.project_id, "project_id"),
            siteId: c.body.site_id == null ? null : positiveInt(c.body.site_id, "site_id"),
            userId: c.userId,
        });
        await c.audit(client, {
            page: "Attendance", table: "hr_attendance", id: row.attendance_id, action: "MANUAL",
            description: `Manual attendance ${c.body.status} on ${c.body.date}`,
            value: { remarks: c.body.remarks, worked_hours: c.body.worked_hours ?? 0, project_id: c.body.project_id ?? null, site_id: c.body.site_id ?? null },
        });
        return { attendance: row };
    });
});
export const clearAttendanceMark = hr(async (c) => {
    const empId = positiveInt(c.body.employee_id ?? c.query.employee_id, "employee_id");
    await c.assertVisible(empId);
    const date = c.body.date ?? c.query.date;
    if (!isYmd(date)) throw httpError(400, "date must be YYYY-MM-DD");
    return c.tx(async (client) => ({ result: await clearManualAttendance(client, { companyId: c.companyId, employeeId: empId, date }) }));
});

/** Lists the daily manual attendance records for workers allocated to a project. */
export const projectLabourAttendance = hr(async (c) => {
    const projectId = positiveInt(c.params.projectId, "projectId");
    const t = await today(c);
    const { from, to } = dateRange(c.query, `${t.slice(0, 8)}01`, t);
    const project = await c.pool.query(
        `SELECT project_id FROM tbl_project WHERE company_id = $1 AND project_id = $2 AND is_deleted = FALSE`,
        [c.companyId, projectId]);
    if (!project.rows.length) throw httpError(404, "Project not found");
    const scope = await c.scope();
    const params = [c.companyId, projectId, from, to];
    const where = [
        "a.company_id = $1", "a.attendance_date BETWEEN $3 AND $4", "e.employee_category = 'worker'",
        "(a.project_id = $2 OR (a.project_id IS NULL AND assigned.assignment_id IS NOT NULL))",
    ];
    if (scope) { params.push(scope); where.push(`a.employee_id = ANY($${params.length}::int[])`); }
    if (c.query.site_id) { params.push(positiveInt(c.query.site_id, "site_id")); where.push(`COALESCE(a.site_id, assigned.site_id) = $${params.length}`); }
    if (c.query.status) { params.push(c.query.status); where.push(`a.status = $${params.length}`); }
    const r = await c.pool.query(
        `SELECT a.*, COALESCE(a.site_id, assigned.site_id) AS project_site_id, ${NAME} AS employee_name, e.employee_code, s.site_name
           FROM hr_attendance a JOIN hr_employees e ON e.employee_id = a.employee_id
           LEFT JOIN LATERAL (
               SELECT pa.assignment_id, pa.site_id FROM hr_project_assignments pa
                WHERE pa.company_id = a.company_id AND pa.employee_id = a.employee_id AND pa.project_id = $2
                  AND pa.is_active = TRUE AND pa.start_date <= a.attendance_date
                  AND (pa.end_date IS NULL OR pa.end_date >= a.attendance_date)
                ORDER BY pa.assignment_id LIMIT 1
           ) assigned ON TRUE
           LEFT JOIN tbl_project_sites s ON s.site_id = COALESCE(a.site_id, assigned.site_id)
          WHERE ${where.join(" AND ")} ORDER BY a.attendance_date DESC, s.site_name, e.employee_code`,
        params);
    return { project_id: projectId, attendance: r.rows, from, to };
});

/** Records an all-or-nothing project/site labour attendance batch for one date. */
export const markProjectLabourAttendance = hr(async (c) => {
    const projectId = positiveInt(c.params.projectId, "projectId");
    const { date, entries } = c.body;
    if (!isYmd(date)) throw httpError(400, "date must be YYYY-MM-DD");
    if (!Array.isArray(entries) || entries.length === 0 || entries.length > 250 ||
        entries.some((entry) => !entry || typeof entry !== "object" || Array.isArray(entry))) {
        throw httpError(400, "entries must contain between 1 and 250 worker attendance records");
    }
    const ids = entries.map((entry) => positiveInt(entry.employee_id, "employee_id"));
    if (new Set(ids).size !== ids.length) throw httpError(400, "Each worker can appear only once per attendance date");
    for (const id of ids) await c.assertVisible(id);

    return c.tx(async (client) => {
        const attendance = [];
        const affected = new Set((await client.query(
            `SELECT DISTINCT project_id FROM hr_timesheets
              WHERE company_id = $1 AND employee_id = ANY($2::int[]) AND work_date = $3 AND source = 'auto'`,
            [c.companyId, ids, date])).rows.map((row) => row.project_id));
        for (let i = 0; i < entries.length; i++) {
            const entry = entries[i];
            const siteId = entry.site_id == null
                ? (c.body.site_id == null ? null : positiveInt(c.body.site_id, "site_id"))
                : positiveInt(entry.site_id, "site_id");
            const row = await setManualAttendance(client, {
                companyId: c.companyId, employeeId: ids[i], date, status: entry.status,
                remarks: entry.remarks, workedHours: entry.worked_hours ?? 0,
                projectId, siteId, requireWorker: true, recalculateCosts: false, userId: c.userId,
            });
            await c.audit(client, {
                page: "Project Labour Attendance", table: "hr_attendance", id: row.attendance_id, action: "MANUAL",
                description: `Labour attendance ${entry.status} on ${date} for project ${projectId}`,
                value: { project_id: projectId, site_id: siteId, worked_hours: entry.worked_hours ?? 0, remarks: entry.remarks },
            });
            attendance.push(row);
        }
        const posted = await client.query(
            `SELECT DISTINCT project_id FROM hr_timesheets
              WHERE company_id = $1 AND employee_id = ANY($2::int[]) AND work_date = $3 AND source = 'auto'`,
            [c.companyId, ids, date]);
        posted.rows.forEach((row) => affected.add(row.project_id));
        for (const id of affected) {
            await recalcProjectCost(client, { projectId: id, companyId: c.companyId, category: "labour" });
        }
        // Attendance is saved either way, but a worker with no salary in force on that date gets no
        // timesheet and no project labour cost. Say so instead of failing silently.
        const paid = entries.filter((entry) => ["present", "half_day"].includes(entry.status)).map((entry) => Number(entry.employee_id));
        const salaried = new Set((await client.query(
            `SELECT DISTINCT employee_id FROM hr_employee_salary
              WHERE company_id = $1 AND employee_id = ANY($2::int[]) AND effective_from <= $3`,
            [c.companyId, paid, date])).rows.map((row) => row.employee_id));
        const noSalary = paid.filter((id) => !salaried.has(id));
        const warnings = noSalary.length
            ? [`No salary on file for employee_id ${noSalary.join(", ")}: attendance saved, but no timesheet or project labour cost was posted. Add a salary, then post the attendance again.`]
            : [];
        return created({ project_id: projectId, date, attendance, warnings, missing_salary_employee_ids: noSalary });
    });
});

// ---------------------------------------------------------------------------
// Overtime
// ---------------------------------------------------------------------------

export const listOvertime = hr(async (c) => {
    const t = await today(c);
    const { from, to } = dateRange(c.query, `${t.slice(0, 8)}01`, t);
    const scope = await c.scope();
    const params = [c.companyId, from, to];
    const where = ["o.company_id = $1", "o.work_date BETWEEN $2 AND $3"];
    if (scope) { params.push(scope); where.push(`o.employee_id = ANY($${params.length}::int[])`); }
    if (c.query.status) { params.push(c.query.status); where.push(`o.status = $${params.length}`); }
    const r = await c.pool.query(
        `SELECT o.*, ${NAME} AS employee_name, e.employee_code FROM hr_overtime o JOIN hr_employees e ON e.employee_id = o.employee_id
          WHERE ${where.join(" AND ")} ORDER BY o.work_date DESC, e.employee_code LIMIT 1000`, params);
    return { overtime: r.rows };
});
export const reviewOvertimeHandler = hr(async (c) => c.tx(async (client) => {
    const id = positiveInt(c.params.overtimeId, "overtimeId");
    const own = await client.query(`SELECT employee_id FROM hr_overtime WHERE company_id = $1 AND overtime_id = $2`, [c.companyId, id]);
    if (!own.rows.length) throw httpError(404, "Overtime entry not found");
    await c.assertVisible(own.rows[0].employee_id);
    const row = await reviewOvertime(client, { companyId: c.companyId, overtimeId: id, decision: c.body.decision, decidedBy: c.userId, remarks: c.body.remarks ?? null });
    await c.audit(client, { page: "Overtime", table: "hr_overtime", id, action: String(c.body.decision).toUpperCase(), description: `Overtime ${c.body.decision}` });
    return { overtime: row };
}));

// ---------------------------------------------------------------------------
// Leave
// ---------------------------------------------------------------------------

export const listLeaveRequests = hr(async (c) => {
    const scope = await c.scope();
    const params = [c.companyId];
    const where = ["l.company_id = $1"];
    if (scope) { params.push(scope); where.push(`l.employee_id = ANY($${params.length}::int[])`); }
    for (const [q, col] of [["status", "l.status"], ["employee_id", "l.employee_id"], ["leave_type_id", "l.leave_type_id"]]) {
        if (c.query[q]) { params.push(c.query[q]); where.push(`${col} = $${params.length}`); }
    }
    if (c.query.from) { params.push(c.query.from); where.push(`l.end_date >= $${params.length}`); }
    if (c.query.to) { params.push(c.query.to); where.push(`l.start_date <= $${params.length}`); }
    const { limit, offset } = paging(c.query, 200);
    params.push(limit, offset);
    const r = await c.pool.query(
        `SELECT l.*, t.name AS leave_type, t.code AS leave_code, ${NAME} AS employee_name, e.employee_code, COUNT(*) OVER()::int AS total_count
           FROM hr_leave_requests l JOIN hr_leave_types t ON t.leave_type_id = l.leave_type_id JOIN hr_employees e ON e.employee_id = l.employee_id
          WHERE ${where.join(" AND ")} ORDER BY l.created_at DESC LIMIT $${params.length - 1} OFFSET $${params.length}`, params);
    return { leave_requests: r.rows.map(({ total_count, ...x }) => x), total: r.rows[0]?.total_count ?? 0, limit, offset };
});

export const applyLeaveHandler = hr(async (c) => {
    const b = c.body;
    const onBehalf = b.employee_id != null && Number(b.employee_id) !== (await c.selfId());
    const empId = await c.actingEmployee(b.employee_id, "hr_leave:manage");
    if (!isYmd(b.start_date)) throw httpError(400, "start_date must be YYYY-MM-DD");
    const isHalf = b.is_half_day === true;
    if (!isHalf && !isYmd(b.end_date ?? b.start_date)) throw httpError(400, "end_date must be YYYY-MM-DD");
    return created({
        leave: await c.tx(async (client) => {
            const row = await applyLeave(client, {
                companyId: c.companyId, employeeId: empId, leaveTypeId: positiveInt(b.leave_type_id, "leave_type_id"), start: b.start_date,
                end: b.end_date ?? b.start_date, isHalf, halfPart: b.half_day_part ?? null, reason: b.reason ?? null,
                attachmentKey: b.attachment_key ?? null, appliedBy: c.userId, ignoreBackdate: onBehalf,
            });
            await c.audit(client, { page: "Leave", table: "hr_leave_requests", id: row.leave_id, action: "CREATE", description: `Leave applied (${row.total_days} days)` });
            return row;
        }),
    });
});

async function leaveReprocess(client, args) { return processAttendance(client, args); }

export const decideLeaveHandler = hr(async (c) => c.tx(async (client) => {
    const id = positiveInt(c.params.leaveId, "leaveId");
    const own = await client.query(`SELECT employee_id FROM hr_leave_requests WHERE company_id = $1 AND leave_id = $2`, [c.companyId, id]);
    if (!own.rows.length) throw httpError(404, "Leave request not found");
    await c.assertVisible(own.rows[0].employee_id);
    if (own.rows[0].employee_id === (await c.selfId()) && !(await c.can("hr_scope:all"))) throw httpError(403, "You cannot decide your own leave request");
    const row = await decideLeave(client, { companyId: c.companyId, leaveId: id, decision: c.body.decision, decidedBy: c.userId, remarks: c.body.remarks ?? null, reprocess: leaveReprocess });
    await c.audit(client, { page: "Leave", table: "hr_leave_requests", id, action: String(c.body.decision).toUpperCase(), description: `Leave ${c.body.decision}` });
    return { leave: row };
}));

export const cancelLeaveHandler = hr(async (c) => c.tx(async (client) => {
    const id = positiveInt(c.params.leaveId, "leaveId");
    const own = await client.query(`SELECT employee_id FROM hr_leave_requests WHERE company_id = $1 AND leave_id = $2`, [c.companyId, id]);
    if (!own.rows.length) throw httpError(404, "Leave request not found");
    const mine = own.rows[0].employee_id === (await c.selfId());
    if (mine) await c.require("hr_self:access");
    else { await c.require("hr_leave:manage"); await c.assertVisible(own.rows[0].employee_id); }
    const row = await cancelLeave(client, { companyId: c.companyId, leaveId: id, userId: c.userId, reprocess: leaveReprocess });
    await c.audit(client, { page: "Leave", table: "hr_leave_requests", id, action: "CANCEL", description: "Leave cancelled" });
    return { leave: row };
}));

export const listLeaveBalances = hr(async (c) => {
    const s = await getSettings(c.pool, c.companyId);
    const year = c.query.year ? Number(c.query.year) : leaveYearOf(await today(c), Number(s.leave_year_start_month));
    const scope = await c.scope();
    const params = [c.companyId, year];
    const where = ["b.company_id = $1", "b.leave_year = $2"];
    if (scope) { params.push(scope); where.push(`b.employee_id = ANY($${params.length}::int[])`); }
    if (c.query.employee_id) { params.push(positiveInt(c.query.employee_id, "employee_id")); where.push(`b.employee_id = $${params.length}`); }
    const r = await c.pool.query(
        `SELECT b.*, t.code, t.name AS leave_type, ${NAME} AS employee_name, e.employee_code
           FROM hr_leave_balances b JOIN hr_leave_types t ON t.leave_type_id = b.leave_type_id JOIN hr_employees e ON e.employee_id = b.employee_id
          WHERE ${where.join(" AND ")} ORDER BY e.employee_code, t.sort_order`, params);
    return { year, balances: r.rows };
});
export const leaveLedger = hr(async (c) => {
    const id = await c.assertVisible(positiveInt(c.params.employeeId, "employeeId"));
    const params = [c.companyId, id];
    let extra = "";
    if (c.query.leave_type_id) { params.push(positiveInt(c.query.leave_type_id, "leave_type_id")); extra = ` AND l.leave_type_id = $${params.length}`; }
    const r = await c.pool.query(
        `SELECT l.*, t.code FROM hr_leave_ledger l JOIN hr_leave_types t ON t.leave_type_id = l.leave_type_id
          WHERE l.company_id = $1 AND l.employee_id = $2${extra} ORDER BY l.created_at DESC, l.ledger_id DESC LIMIT 500`, params);
    return { ledger: r.rows };
});
export const adjustLeaveBalance = hr(async (c) => {
    const b = c.body;
    const empId = positiveInt(b.employee_id, "employee_id");
    await c.assertVisible(empId);
    if (!String(b.remarks ?? "").trim()) throw httpError(400, "remarks are required for a balance adjustment");
    const s = await getSettings(c.pool, c.companyId);
    const year = b.year ? Number(b.year) : leaveYearOf(await today(c), Number(s.leave_year_start_month));
    return c.tx(async (client) => {
        const available = await adjustBalance(client, { companyId: c.companyId, employeeId: empId, leaveTypeId: positiveInt(b.leave_type_id, "leave_type_id"), year, days: Number(b.days), remarks: String(b.remarks).trim(), userId: c.userId });
        await c.audit(client, { page: "Leave", table: "hr_leave_ledger", id: empId, action: "ADJUST", description: `Leave balance adjusted by ${b.days}`, value: { remarks: b.remarks } });
        return { available };
    });
});

// ---------------------------------------------------------------------------
// Timesheets (project labour)
// ---------------------------------------------------------------------------

export const listTimesheets = hr(async (c) => {
    const t = await today(c);
    const { from, to } = dateRange(c.query, `${t.slice(0, 8)}01`, t);
    const scope = await c.scope();
    const params = [c.companyId, from, to];
    const where = ["ts.company_id = $1", "ts.work_date BETWEEN $2 AND $3"];
    if (scope) { params.push(scope); where.push(`ts.employee_id = ANY($${params.length}::int[])`); }
    for (const [q, col] of [["employee_id", "ts.employee_id"], ["project_id", "ts.project_id"], ["status", "ts.status"]]) {
        if (c.query[q]) { params.push(c.query[q]); where.push(`${col} = $${params.length}`); }
    }
    const r = await c.pool.query(
        `SELECT ts.*, p.project_name, ${NAME} AS employee_name, e.employee_code FROM hr_timesheets ts
           JOIN tbl_project p ON p.project_id = ts.project_id JOIN hr_employees e ON e.employee_id = ts.employee_id
          WHERE ${where.join(" AND ")} ORDER BY ts.work_date DESC, e.employee_code LIMIT 1000`, params);
    const totals = r.rows.filter((x) => x.status === "approved").reduce((t2, x) => t2 + Number(x.total_cost), 0);
    return { timesheets: r.rows, approved_cost: Math.round(totals * 100) / 100 };
});

export const projectLabourCost = hr(async (c) => {
    const projectId = positiveInt(c.params.projectId, "projectId");
    const r = await c.pool.query(
        `SELECT e.employee_id, e.employee_code, ${NAME} AS employee_name, SUM(ts.regular_hours + ts.overtime_hours)::numeric(10,2) AS hours, SUM(ts.total_cost)::numeric(14,2) AS cost
           FROM hr_timesheets ts JOIN hr_employees e ON e.employee_id = ts.employee_id
          WHERE ts.company_id = $1 AND ts.project_id = $2 AND ts.status = 'approved' GROUP BY e.employee_id ORDER BY cost DESC`, [c.companyId, projectId]);
    return { project_id: projectId, employees: r.rows, total_cost: r.rows.reduce((t, x) => t + Number(x.cost), 0) };
});

export const reviewTimesheet = hr(async (c) => c.tx(async (client) => {
    const id = positiveInt(c.params.timesheetId, "timesheetId");
    if (!["approved", "rejected"].includes(c.body.decision)) throw httpError(400, "decision must be approved or rejected");
    const cur = (await client.query(`SELECT * FROM hr_timesheets WHERE company_id = $1 AND timesheet_id = $2 FOR UPDATE`, [c.companyId, id])).rows[0];
    if (!cur) throw httpError(404, "Timesheet not found");
    await c.assertVisible(cur.employee_id);
    const locked = await client.query(`SELECT 1 FROM hr_attendance WHERE company_id = $1 AND employee_id = $2 AND attendance_date = $3 AND is_locked`, [c.companyId, cur.employee_id, cur.work_date]);
    if (locked.rows.length) throw httpError(409, "That day is locked by an approved payroll run");
    // a reviewed auto timesheet becomes a manual decision so reprocessing does not overwrite it
    const r = await client.query(
        `UPDATE hr_timesheets SET status = $3, source = 'manual', approved_by = $4, approved_at = CURRENT_TIMESTAMP, remarks = COALESCE($5, remarks), updated_at = CURRENT_TIMESTAMP
          WHERE company_id = $1 AND timesheet_id = $2 RETURNING *`, [c.companyId, id, c.body.decision, c.userId, c.body.remarks ?? null]);
    await recalcProjectCost(client, { projectId: cur.project_id, companyId: c.companyId, category: "labour" });
    await c.audit(client, { page: "Timesheets", table: "hr_timesheets", id, action: c.body.decision.toUpperCase(), description: `Timesheet ${c.body.decision}` });
    return { timesheet: r.rows[0] };
}));

// ---------------------------------------------------------------------------
// Self service
// ---------------------------------------------------------------------------

export const myProfile = hr(async (c) => {
    const me = await c.requireSelf();
    const t = await today(c);
    const [emp, todayAtt, balances, pending] = await Promise.all([
        getEmployee(c.pool, { companyId: c.companyId, employeeId: me.employee_id, includePrivate: true }),
        c.pool.query(`SELECT * FROM hr_attendance WHERE company_id = $1 AND employee_id = $2 AND attendance_date = $3`, [c.companyId, me.employee_id, t]),
        listBalancesFor(c, me.employee_id),
        c.pool.query(`SELECT COUNT(*)::int AS n FROM hr_leave_requests WHERE company_id = $1 AND employee_id = $2 AND status = 'pending'`, [c.companyId, me.employee_id]),
    ]);
    return { employee: emp, today: t, today_attendance: todayAtt.rows[0] ?? null, leave_balances: balances, pending_leave_requests: pending.rows[0].n };
});

async function listBalancesFor(c, employeeId) {
    const s = await getSettings(c.pool, c.companyId);
    const year = leaveYearOf(await today(c), Number(s.leave_year_start_month));
    const r = await c.pool.query(
        `SELECT t.leave_type_id, t.code, t.name, COALESCE(b.available_days, 0) AS available_days, COALESCE(b.used_days, 0) AS used_days
           FROM hr_leave_types t LEFT JOIN hr_leave_balances b ON b.leave_type_id = t.leave_type_id AND b.employee_id = $2 AND b.leave_year = $3
          WHERE t.company_id = $1 AND t.is_active AND t.tracks_balance ORDER BY t.sort_order`, [c.companyId, employeeId, year]);
    return r.rows;
}

export const myAttendance = hr(async (c) => {
    const me = await c.requireSelf();
    const t = await today(c);
    const { from, to } = dateRange(c.query, `${t.slice(0, 8)}01`, t);
    const r = await c.pool.query(
        `SELECT * FROM hr_attendance WHERE company_id = $1 AND employee_id = $2 AND attendance_date BETWEEN $3 AND $4 ORDER BY attendance_date DESC`,
        [c.companyId, me.employee_id, from, to]);
    return { attendance: r.rows, from, to };
});

export const myLeave = hr(async (c) => {
    const me = await c.requireSelf();
    const r = await c.pool.query(
        `SELECT l.*, t.name AS leave_type FROM hr_leave_requests l JOIN hr_leave_types t ON t.leave_type_id = l.leave_type_id
          WHERE l.company_id = $1 AND l.employee_id = $2 ORDER BY l.created_at DESC LIMIT 100`, [c.companyId, me.employee_id]);
    return { leave_requests: r.rows, balances: await listBalancesFor(c, me.employee_id) };
});

export { toYmd };
