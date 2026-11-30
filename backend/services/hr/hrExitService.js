// services/hr/hrExitService.js
//
// Employee exit lifecycle: request -> approve (notice period starts, offboarding
// checklist, full-and-final settlement computed) -> automatic completion on the
// day after the last working date (employee exited, ERP login deactivated).
//
// Salary for the final (part) month flows through the normal payroll run, which
// pro-rates by the employment window. The extra settlement items (leave
// encashment, gratuity, notice recovery) are posted as payroll adjustments for
// the last working month, so they are paid by that same run.

import { addDays, isYmd, round2, todayIn, toYmd } from "./hrDates.js";
import { boundaryMinutes, getSettings, httpError, notify, notifyApprovers, usersWithPermission } from "./hrCommon.js";
import { computeSettlement } from "./hrExitEngine.js";
import { costingHourlyRate } from "./hrPayrollEngine.js";
import { leaveYearOf } from "./hrLeaveEngine.js";
import { insertTasks } from "./hrEmployeeService.js";
import { OFFBOARDING_TASKS } from "./hrDefaults.js";
import { processAttendance } from "./hrAttendanceService.js";

const EXIT_TYPES = ["resignation", "termination", "retirement", "end_of_contract", "absconding", "other"];
const num = (v) => Number(v ?? 0);

async function salaryAt(client, companyId, employeeId, ymd) {
    return (await client.query(
        `SELECT * FROM hr_employee_salary WHERE company_id = $1 AND employee_id = $2 AND effective_from <= $3 ORDER BY effective_from DESC LIMIT 1`,
        [companyId, employeeId, ymd])).rows[0] ?? null;
}

/** Builds the settlement for an exit from live balances, loans and salary. */
export async function buildSettlement(client, { companyId, exit }) {
    const emp = (await client.query(
        `SELECT * FROM hr_employees WHERE company_id = $1 AND employee_id = $2`, [companyId, exit.employee_id])).rows[0];
    const settings = await getSettings(client, companyId);
    const lwd = toYmd(exit.last_working_date);
    const salary = await salaryAt(client, companyId, exit.employee_id, lwd);
    if (!salary) return { error: "No salary on file; settlement cannot be computed", lines: [], notes: [], net: 0 };

    const year = leaveYearOf(lwd, Number(settings.leave_year_start_month));
    const balances = (await client.query(
        `SELECT t.code, t.encashable, b.available_days AS available
           FROM hr_leave_balances b JOIN hr_leave_types t ON t.leave_type_id = b.leave_type_id
          WHERE b.company_id = $1 AND b.employee_id = $2 AND b.leave_year = $3 AND t.tracks_balance`,
        [companyId, exit.employee_id, year])).rows.map((r) => ({ ...r, available: num(r.available) }));
    const loans = (await client.query(
        `SELECT COALESCE(SUM(balance), 0) AS outstanding FROM hr_loans WHERE company_id = $1 AND employee_id = $2 AND status = 'active'`,
        [companyId, exit.employee_id])).rows[0];

    // last drawn basic for gratuity: the basic line of the default structure, else the whole gross
    let monthlyWage = num(salary.gross_monthly);
    let dailyRate = salary.pay_basis === "daily" ? num(salary.daily_rate) : round2(costingHourlyRate(salary, settings) * num(settings.standard_daily_hours));
    if (salary.pay_basis === "monthly") {
        dailyRate = round2(num(salary.gross_monthly) / Math.max(1, num(settings.costing_days_per_month)));
        const basic = (await client.query(
            `SELECT sl.calc_type, sl.value FROM hr_salary_structure_lines sl
               JOIN hr_salary_components c ON c.component_id = sl.component_id AND c.is_basic
              WHERE sl.company_id = $1 AND sl.structure_id = COALESCE($2, (SELECT structure_id FROM hr_salary_structures WHERE company_id = $1 AND is_default AND is_active LIMIT 1))
              LIMIT 1`, [companyId, salary.structure_id])).rows[0];
        if (basic?.calc_type === "percent_of_gross") monthlyWage = round2(num(salary.gross_monthly) * num(basic.value) / 100);
        else if (basic?.calc_type === "fixed") monthlyWage = num(basic.value);
    } else {
        monthlyWage = round2(dailyRate * 26);
    }

    return computeSettlement({
        exitType: exit.exit_type, joiningDate: toYmd(emp.joining_date), requestDate: toYmd(exit.request_date), lastWorkingDate: lwd,
        noticeDays: num(exit.notice_days), monthlyWageForGratuity: monthlyWage, dailyRate,
        leaveBalances: balances, loanOutstanding: num(loans.outstanding), settings,
    });
}

/** Replaces the still-pending settlement adjustments of an exit with the freshly computed ones. */
async function postSettlementAdjustments(client, { companyId, exit, settlement, userId }) {
    const lwd = toYmd(exit.last_working_date);
    await client.query(
        `DELETE FROM hr_payroll_adjustments WHERE company_id = $1 AND employee_id = $2 AND source = 'exit' AND status = 'pending' AND payroll_id IS NULL`,
        [companyId, exit.employee_id]);
    for (const l of settlement.lines) {
        await client.query(
            `INSERT INTO hr_payroll_adjustments (company_id, employee_id, period_year, period_month, adjustment_type, code, label, amount, source, created_by)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'exit',$9)`,
            [companyId, exit.employee_id, Number(lwd.slice(0, 4)), Number(lwd.slice(5, 7)), l.type, l.code, l.label, l.amount, userId]);
    }
}

export async function requestExit(client, { companyId, employeeId, exitType = "resignation", requestDate = null, lastWorkingDate = null, noticeDays = null, reason = null, requestedBy }) {
    if (!EXIT_TYPES.includes(exitType)) throw httpError(400, `exit_type must be one of ${EXIT_TYPES.join(", ")}`);
    const settings = await getSettings(client, companyId);
    const today = todayIn(settings.timezone, boundaryMinutes(settings));
    const emp = (await client.query(
        `SELECT * FROM hr_employees WHERE company_id = $1 AND employee_id = $2 AND is_deleted = FALSE FOR UPDATE`, [companyId, employeeId])).rows[0];
    if (!emp) throw httpError(404, "Employee not found");
    if (emp.status === "exited") throw httpError(409, "Employee has already exited");

    const req = requestDate ?? today;
    if (!isYmd(req)) throw httpError(400, "request_date must be YYYY-MM-DD");
    const notice = noticeDays != null ? Number(noticeDays) : Number(emp.notice_period_days ?? settings.default_notice_days);
    if (!Number.isInteger(notice) || notice < 0) throw httpError(400, "notice_days must be a non-negative whole number");
    const lwd = lastWorkingDate ?? addDays(req, notice);
    if (!isYmd(lwd)) throw httpError(400, "last_working_date must be YYYY-MM-DD");
    if (lwd < req) throw httpError(400, "last_working_date cannot be before the request date");
    if (lwd < toYmd(emp.joining_date)) throw httpError(400, "last_working_date is before the joining date");

    const open = await client.query(`SELECT 1 FROM hr_exits WHERE company_id = $1 AND employee_id = $2 AND status IN ('pending','approved')`, [companyId, employeeId]);
    if (open.rows.length) throw httpError(409, "An exit request is already open for this employee");

    const r = await client.query(
        `INSERT INTO hr_exits (company_id, employee_id, exit_type, request_date, notice_days, last_working_date, reason, requested_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING *`, [companyId, employeeId, exitType, req, notice, lwd, reason, requestedBy]);
    await notifyApprovers(client, {
        companyId, employeeId, permission: "hr_exit:approve", category: "exit_request", severity: "action",
        title: `Exit request: ${emp.first_name} ${emp.last_name ?? ""}`.trim(), body: `${exitType}, last working day ${lwd}`,
        refType: "exit", refId: r.rows[0].exit_id, dedupeKey: `exit-request:${r.rows[0].exit_id}`,
    });
    return r.rows[0];
}

export async function reviewExit(client, { companyId, exitId, decision, reviewedBy, remarks = null, lastWorkingDate = null }) {
    if (!["approved", "rejected"].includes(decision)) throw httpError(400, "decision must be approved or rejected");
    const exit = (await client.query(`SELECT * FROM hr_exits WHERE company_id = $1 AND exit_id = $2 FOR UPDATE`, [companyId, exitId])).rows[0];
    if (!exit) throw httpError(404, "Exit request not found");
    if (exit.status !== "pending") throw httpError(409, `Exit request is already ${exit.status}`);

    if (decision === "rejected") {
        return (await client.query(
            `UPDATE hr_exits SET status = 'rejected', reviewed_by = $3, reviewed_at = CURRENT_TIMESTAMP, review_remarks = $4, updated_at = CURRENT_TIMESTAMP
              WHERE company_id = $1 AND exit_id = $2 RETURNING *`, [companyId, exitId, reviewedBy, remarks])).rows[0];
    }

    let lwd = toYmd(exit.last_working_date);
    if (lastWorkingDate) {
        if (!isYmd(lastWorkingDate)) throw httpError(400, "last_working_date must be YYYY-MM-DD");
        if (lastWorkingDate < toYmd(exit.request_date)) throw httpError(400, "last_working_date cannot be before the request date");
        lwd = lastWorkingDate;
    }
    // the exit date must not fall in a month whose payroll is already approved
    const locked = await client.query(
        `SELECT period_year, period_month FROM hr_payroll_runs WHERE company_id = $1 AND status IN ('approved','paid') AND period_end >= $2 AND period_start <= $2`,
        [companyId, lwd]);
    if (locked.rows.length) throw httpError(409, "The last working date falls in a month with approved payroll");

    const updated = (await client.query(
        `UPDATE hr_exits SET status = 'approved', last_working_date = $3, reviewed_by = $4, reviewed_at = CURRENT_TIMESTAMP, review_remarks = $5, updated_at = CURRENT_TIMESTAMP
          WHERE company_id = $1 AND exit_id = $2 RETURNING *`, [companyId, exitId, lwd, reviewedBy, remarks])).rows[0];

    await client.query(
        `UPDATE hr_employees SET status = 'on_notice', exit_date = $3, updated_at = CURRENT_TIMESTAMP WHERE company_id = $1 AND employee_id = $2`,
        [companyId, exit.employee_id, lwd]);
    await insertTasks(client, companyId, exit.employee_id, "offboarding", OFFBOARDING_TASKS, lwd);
    return recomputeSettlement(client, { companyId, exitId, userId: reviewedBy, exit: updated });
}

/** Recomputes the full-and-final settlement while it is not finalized. */
export async function recomputeSettlement(client, { companyId, exitId, userId, exit = null }) {
    const row = exit ?? (await client.query(`SELECT * FROM hr_exits WHERE company_id = $1 AND exit_id = $2 FOR UPDATE`, [companyId, exitId])).rows[0];
    if (!row) throw httpError(404, "Exit request not found");
    if (!["approved", "completed"].includes(row.status)) throw httpError(409, "Settlement is computed once the exit is approved");
    if (row.settlement_status === "finalized") throw httpError(409, "The settlement is finalized");
    const settlement = await buildSettlement(client, { companyId, exit: row });
    if (!settlement.error) await postSettlementAdjustments(client, { companyId, exit: row, settlement, userId });
    return (await client.query(
        `UPDATE hr_exits SET settlement = $3::jsonb, settlement_status = 'computed', updated_at = CURRENT_TIMESTAMP
          WHERE company_id = $1 AND exit_id = $2 RETURNING *`, [companyId, row.exit_id, JSON.stringify(settlement)])).rows[0];
}

export async function finalizeSettlement(client, { companyId, exitId }) {
    const row = (await client.query(`SELECT * FROM hr_exits WHERE company_id = $1 AND exit_id = $2 FOR UPDATE`, [companyId, exitId])).rows[0];
    if (!row) throw httpError(404, "Exit request not found");
    if (row.settlement_status !== "computed") throw httpError(409, "Compute the settlement first");
    if (row.settlement?.error) throw httpError(409, row.settlement.error);
    const pending = await client.query(
        `SELECT COUNT(*)::int AS n FROM hr_tasks WHERE company_id = $1 AND employee_id = $2 AND kind = 'offboarding' AND status = 'pending' AND is_deleted = FALSE`,
        [companyId, row.employee_id]);
    const r = (await client.query(
        `UPDATE hr_exits SET settlement_status = 'finalized', updated_at = CURRENT_TIMESTAMP WHERE company_id = $1 AND exit_id = $2 RETURNING *`,
        [companyId, exitId])).rows[0];
    return { ...r, pending_offboarding_tasks: pending.rows[0].n };
}

export async function cancelExit(client, { companyId, exitId }) {
    const exit = (await client.query(`SELECT * FROM hr_exits WHERE company_id = $1 AND exit_id = $2 FOR UPDATE`, [companyId, exitId])).rows[0];
    if (!exit) throw httpError(404, "Exit request not found");
    if (!["pending", "approved"].includes(exit.status)) throw httpError(409, `A ${exit.status} exit cannot be cancelled`);
    const applied = await client.query(
        `SELECT 1 FROM hr_payroll_adjustments WHERE company_id = $1 AND employee_id = $2 AND source = 'exit' AND status = 'applied' LIMIT 1`, [companyId, exit.employee_id]);
    if (applied.rows.length) throw httpError(409, "Settlement items are already part of a payroll run; cancel that run first");
    await client.query(
        `DELETE FROM hr_payroll_adjustments WHERE company_id = $1 AND employee_id = $2 AND source = 'exit' AND status = 'pending'`, [companyId, exit.employee_id]);
    await client.query(
        `UPDATE hr_employees SET status = 'active', exit_date = NULL, updated_at = CURRENT_TIMESTAMP WHERE company_id = $1 AND employee_id = $2 AND status = 'on_notice'`,
        [companyId, exit.employee_id]);
    await client.query(
        `UPDATE hr_tasks SET is_deleted = TRUE WHERE company_id = $1 AND employee_id = $2 AND kind = 'offboarding' AND status = 'pending'`, [companyId, exit.employee_id]);
    return (await client.query(
        `UPDATE hr_exits SET status = 'cancelled', settlement_status = 'none', settlement = NULL, updated_at = CURRENT_TIMESTAMP
          WHERE company_id = $1 AND exit_id = $2 RETURNING *`, [companyId, exitId])).rows[0];
}

/**
 * Automation: every approved exit whose last working date has passed becomes
 * "exited" - the employee is closed, the linked ERP login is deactivated, the
 * final days are processed, and HR is told if the settlement is not final.
 */
export async function completeDueExits(client, companyId, today) {
    const due = (await client.query(
        `SELECT * FROM hr_exits WHERE company_id = $1 AND status = 'approved' AND last_working_date < $2 ORDER BY exit_id FOR UPDATE`,
        [companyId, today])).rows;
    const completed = [];
    for (const exit of due) {
        const lwd = toYmd(exit.last_working_date);
        await processAttendance(client, { companyId, employeeIds: [exit.employee_id], from: addDays(lwd, -3), to: lwd });
        const emp = (await client.query(
            `UPDATE hr_employees SET status = 'exited', exit_date = $3, updated_at = CURRENT_TIMESTAMP
              WHERE company_id = $1 AND employee_id = $2 RETURNING user_id, first_name, last_name, employee_code`, [companyId, exit.employee_id, lwd])).rows[0];
        if (emp.user_id) {
            await client.query(`UPDATE users SET status = 'inactive', updated_at = CURRENT_TIMESTAMP WHERE company_id = $1 AND user_id = $2`, [companyId, emp.user_id]);
        }
        await client.query(`UPDATE hr_exits SET status = 'completed', completed_at = CURRENT_TIMESTAMP, updated_at = CURRENT_TIMESTAMP WHERE exit_id = $1`, [exit.exit_id]);
        await client.query(
            `UPDATE hr_leave_requests SET status = 'cancelled', updated_at = CURRENT_TIMESTAMP
              WHERE company_id = $1 AND employee_id = $2 AND status = 'pending' AND start_date > $3`, [companyId, exit.employee_id, lwd]);
        await notify(client, {
            companyId, userIds: await usersWithPermission(client, companyId, "hr_exit:manage"), category: "exit_completed", severity: "info",
            title: `${emp.first_name} ${emp.last_name ?? ""} (${emp.employee_code}) has exited`.replace("  ", " "),
            body: exit.settlement_status === "finalized" ? "Settlement is finalized." : "The settlement is not finalized yet.",
            refType: "exit", refId: exit.exit_id, dedupeKey: `exit-completed:${exit.exit_id}`,
        });
        completed.push(exit.exit_id);
    }
    return { completed: completed.length };
}
