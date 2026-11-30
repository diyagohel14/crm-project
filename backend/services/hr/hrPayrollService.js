// services/hr/hrPayrollService.js
//
// Payroll lifecycle: generate (draft) -> approve (locks attendance, recovers
// loans) -> pay (per employee, partial payments and reversals supported).
// Generation is deterministic and re-runnable while the run is still a draft:
// regenerating releases everything the previous draft claimed first.

import { addDays, addMonths, monthRange, round2, toYmd, todayIn } from "./hrDates.js";
import {
    boundaryMinutes, getSettings, httpError, loadCalendar, notify, usersWithPermission,
} from "./hrCommon.js";
import { computePayrollItem, summarizePeriodAttendance } from "./hrPayrollEngine.js";
import { processAttendance } from "./hrAttendanceService.js";

const num = (v) => Number(v ?? 0);

/** Salary in force at the end of the month; a mid-month revision between two monthly salaries is day-weighted. */
/** Runs query thunks one at a time on a single transaction client. */
async function runSerial(thunks) {
    const out = [];
    for (const t of thunks) out.push(await t());
    return out;
}

export function effectiveSalary(salaries, periodStart, periodEnd) {
    const asc = [...salaries].sort((a, b) => toYmd(a.effective_from).localeCompare(toYmd(b.effective_from)));
    const latest = [...asc].reverse().find((s) => toYmd(s.effective_from) <= periodEnd);
    if (!latest) return { salary: null, revised: false };
    const before = [...asc].reverse().find((s) => toYmd(s.effective_from) < periodStart);
    const inside = asc.filter((s) => toYmd(s.effective_from) >= periodStart && toYmd(s.effective_from) <= periodEnd);
    if (!inside.length || !before || [before, ...inside].some((s) => s.pay_basis !== "monthly")) {
        return { salary: latest, revised: inside.length > 0 };
    }
    // day-weighted gross across the segments of the month
    const days = (a, b) => Math.round((new Date(`${b}T00:00:00Z`) - new Date(`${a}T00:00:00Z`)) / 86400000);
    const segs = [before, ...inside];
    let weighted = 0;
    const total = days(periodStart, periodEnd) + 1;
    segs.forEach((s, i) => {
        const from = i === 0 ? periodStart : toYmd(s.effective_from);
        const to = i === segs.length - 1 ? addDays(periodEnd, 1) : toYmd(segs[i + 1].effective_from);
        weighted += num(s.gross_monthly) * days(from, to);
    });
    return { salary: { ...latest, gross_monthly: round2(weighted / total) }, revised: true };
}

async function releaseClaims(client, companyId, payrollId) {
    await client.query(`UPDATE hr_overtime SET payroll_id = NULL WHERE company_id = $1 AND payroll_id = $2`, [companyId, payrollId]);
    await client.query(
        `UPDATE hr_payroll_adjustments SET status = 'pending', payroll_id = NULL WHERE company_id = $1 AND payroll_id = $2 AND status = 'applied'`,
        [companyId, payrollId]);
    await client.query(`UPDATE hr_attendance SET is_locked = FALSE, payroll_id = NULL WHERE company_id = $1 AND payroll_id = $2`, [companyId, payrollId]);
    // give recovered loan installments back
    const reps = await client.query(
        `SELECT r.repayment_id, r.loan_id, r.amount FROM hr_loan_repayments r
           JOIN hr_payroll_items i ON i.payroll_item_id = r.payroll_item_id WHERE i.company_id = $1 AND i.payroll_id = $2`, [companyId, payrollId]);
    for (const r of reps.rows) {
        await client.query(`UPDATE hr_loans SET balance = balance + $2, status = 'active', updated_at = CURRENT_TIMESTAMP WHERE loan_id = $1`, [r.loan_id, r.amount]);
        await client.query(`DELETE FROM hr_loan_repayments WHERE repayment_id = $1`, [r.repayment_id]);
    }
}

/**
 * Builds (or rebuilds) the draft payroll run for a month.
 * @returns the run row with its totals
 */
export async function generatePayroll(client, { companyId, year, month, userId = null, mode = "manual" }) {
    if (!Number.isInteger(year) || !Number.isInteger(month) || month < 1 || month > 12) throw httpError(400, "year and month are required");
    const settings = await getSettings(client, companyId);
    const bMin = boundaryMinutes(settings);
    const today = todayIn(settings.timezone, bMin);
    const { start, end } = monthRange(year, month);
    if (start > today) throw httpError(400, "Cannot generate payroll for a future month");

    const existing = (await client.query(
        `SELECT * FROM hr_payroll_runs WHERE company_id = $1 AND period_year = $2 AND period_month = $3 AND status <> 'cancelled' FOR UPDATE`,
        [companyId, year, month])).rows[0];
    if (existing && existing.status !== "draft") throw httpError(409, `Payroll for ${year}-${String(month).padStart(2, "0")} is already ${existing.status}`);
    if (existing) {
        await releaseClaims(client, companyId, existing.payroll_id);
        await client.query(`DELETE FROM hr_payroll_runs WHERE payroll_id = $1`, [existing.payroll_id]);
    }

    const through = end < today ? end : addDays(today, -1);
    await processAttendance(client, { companyId, from: start, to: through });

    const run = (await client.query(
        `INSERT INTO hr_payroll_runs (company_id, period_year, period_month, period_start, period_end, generated_mode, generated_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING *`, [companyId, year, month, start, end, mode, userId])).rows[0];

    const emps = (await client.query(
        `SELECT e.* FROM hr_employees e
          WHERE e.company_id = $1 AND e.is_deleted = FALSE AND e.joining_date <= $3
            AND ((e.exit_date IS NULL OR e.exit_date >= $2)
                 OR EXISTS (SELECT 1 FROM hr_payroll_adjustments a WHERE a.employee_id = e.employee_id AND a.company_id = $1
                             AND a.period_year = $4 AND a.period_month = $5 AND a.status = 'pending' AND a.payroll_id IS NULL))
          ORDER BY e.employee_code`, [companyId, start, end, year, month])).rows;
    const ids = emps.map((e) => e.employee_id);

    // one transaction client cannot run queries concurrently, so these run one after another
    const [salRows, lineRows, attRows, otRows, adjRows, loanRows, ruleRows] = await runSerial([
        () => client.query(`SELECT * FROM hr_employee_salary WHERE company_id = $1 AND employee_id = ANY($2) AND effective_from <= $3 ORDER BY effective_from DESC`, [companyId, ids, end]),
        () => client.query(
            `SELECT sl.structure_id, sl.calc_type, sl.value, c.component_id, c.code, c.name, c.is_basic, c.include_in_pf_wage, c.include_in_esi_wage, c.sort_order
               FROM hr_salary_structure_lines sl JOIN hr_salary_components c ON c.component_id = sl.component_id
              WHERE sl.company_id = $1 AND c.is_active = TRUE AND c.component_type = 'earning'`, [companyId]),
        () => client.query(`SELECT * FROM hr_attendance WHERE company_id = $1 AND employee_id = ANY($2) AND attendance_date BETWEEN $3 AND $4`, [companyId, ids, start, end]),
        () => client.query(
            `SELECT employee_id, SUM(hours) AS hours, SUM(hours * multiplier) AS weighted FROM hr_overtime
              WHERE company_id = $1 AND employee_id = ANY($2) AND status = 'approved' AND payroll_id IS NULL AND work_date BETWEEN $3 AND $4
              GROUP BY employee_id`, [companyId, ids, start, end]),
        () => client.query(
            `SELECT * FROM hr_payroll_adjustments WHERE company_id = $1 AND employee_id = ANY($2) AND period_year = $3 AND period_month = $4
                AND status = 'pending' AND payroll_id IS NULL ORDER BY adjustment_id`, [companyId, ids, year, month]),
        () => client.query(
            `SELECT * FROM hr_loans WHERE company_id = $1 AND employee_id = ANY($2) AND status = 'active' AND balance > 0
                AND (start_year < $3 OR (start_year = $3 AND start_month <= $4)) ORDER BY loan_id`, [companyId, ids, year, month]),
        () => client.query(`SELECT * FROM hr_statutory_rules WHERE company_id = $1 AND is_active = TRUE`, [companyId]),
    ]);
    const group = (rows, key) => rows.reduce((m, r) => (m.set(r[key], [...(m.get(r[key]) ?? []), r]), m), new Map());
    const salaries = group(salRows.rows, "employee_id");
    const attByEmp = group(attRows.rows, "employee_id");
    const adjByEmp = group(adjRows.rows, "employee_id");
    const loansByEmp = group(loanRows.rows, "employee_id");
    const otByEmp = new Map(otRows.rows.map((r) => [r.employee_id, r]));
    const linesByStructure = group(lineRows.rows, "structure_id");
    const defaultStructure = (await client.query(`SELECT structure_id FROM hr_salary_structures WHERE company_id = $1 AND is_default AND is_active LIMIT 1`, [companyId])).rows[0]?.structure_id;
    const cal = await loadCalendar(client, companyId, start, end, settings);

    const exceptions = [];
    const totals = { gross: 0, ded: 0, net: 0, employer: 0, count: 0 };
    const pastEnd = end >= today;
    if (pastEnd) exceptions.push({ severity: "warning", message: `The month is not over yet (today is ${today}); this run is provisional and cannot be approved until ${addDays(end, 1)}` });

    for (const emp of emps) {
        const { salary, revised } = effectiveSalary(salaries.get(emp.employee_id) ?? [], start, end);
        if (!salary) {
            exceptions.push({ severity: "error", employee_id: emp.employee_id, employee_code: emp.employee_code, message: "No salary on file; employee skipped" });
            continue;
        }
        const rows = new Map((attByEmp.get(emp.employee_id) ?? []).map((r) => [toYmd(r.attendance_date), r]));
        const att = summarizePeriodAttendance({
            periodStart: start, periodEnd: end, joining: toYmd(emp.joining_date), exit: emp.exit_date ? toYmd(emp.exit_date) : null,
            rows, dayType: (d) => cal.dayType(d, emp.branch_id), today, settings,
        });
        const ot = otByEmp.get(emp.employee_id);
        const structureLines = salary.pay_basis === "monthly" ? (linesByStructure.get(salary.structure_id ?? defaultStructure) ?? []) : [];
        const loans = (loansByEmp.get(emp.employee_id) ?? []).map((l) => ({ loan_id: l.loan_id, installment: num(l.installment_amount), balance: num(l.balance) }));

        const calc = computePayrollItem({
            employee: emp, salary, structureLines, attendance: att,
            overtime: { hours: num(ot?.hours), weightedHours: num(ot?.weighted) },
            rules: ruleRows.rows, settings, adjustments: adjByEmp.get(emp.employee_id) ?? [], loans,
        });
        if (revised) calc.warnings.push("Salary was revised during this month; gross is day-weighted");
        if (att.missingDays > 0) calc.warnings.push(`${att.missingDays} working day(s) had no attendance record and were treated as absent`);
        if (!emp.bank_account_enc && !emp.ifsc_code) calc.warnings.push("No bank details on file");
        if (calc.net_pay === 0 && calc.gross_earnings > 0) exceptions.push({ severity: "warning", employee_id: emp.employee_id, employee_code: emp.employee_code, message: "Net pay is zero after deductions" });

        const item = (await client.query(
            `INSERT INTO hr_payroll_items
               (company_id, payroll_id, employee_id, salary_id, pay_basis, period_days, payable_days, lop_days, present_days, paid_leave_days,
                late_marks, overtime_hours, gross_earnings, total_deductions, employer_contributions, net_pay, warnings)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17::jsonb) RETURNING payroll_item_id`,
            [companyId, run.payroll_id, emp.employee_id, salary.salary_id, calc.pay_basis, calc.period_days, calc.payable_days, calc.lop_days,
                calc.present_days, calc.paid_leave_days, calc.late_marks, calc.overtime_hours, calc.gross_earnings, calc.total_deductions,
                calc.employer_contributions, calc.net_pay, JSON.stringify(calc.warnings)])).rows[0];
        for (const l of calc.lines) {
            await client.query(
                `INSERT INTO hr_payroll_item_lines (company_id, payroll_item_id, line_type, code, name, source, full_amount, amount, is_statutory, ref_id, sort_order)
                 VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
                [companyId, item.payroll_item_id, l.line_type, l.code, l.name, l.source, l.full_amount, l.amount, l.is_statutory, l.ref_id, l.sort_order]);
        }
        const appliedAdj = calc.lines.filter((l) => l.source === "adjustment").map((l) => l.ref_id);
        if (appliedAdj.length) {
            await client.query(`UPDATE hr_payroll_adjustments SET status = 'applied', payroll_id = $2 WHERE adjustment_id = ANY($1)`, [appliedAdj, run.payroll_id]);
        }
        if (ot) {
            await client.query(
                `UPDATE hr_overtime SET payroll_id = $2 WHERE company_id = $1 AND employee_id = $3 AND status = 'approved' AND payroll_id IS NULL AND work_date BETWEEN $4 AND $5`,
                [companyId, run.payroll_id, emp.employee_id, start, end]);
        }
        totals.gross += calc.gross_earnings; totals.ded += calc.total_deductions; totals.net += calc.net_pay; totals.employer += calc.employer_contributions; totals.count++;
    }

    const updated = await client.query(
        `UPDATE hr_payroll_runs SET employee_count = $2, total_gross = $3, total_deductions = $4, total_net = $5, total_employer_cost = $6, exceptions = $7::jsonb
          WHERE payroll_id = $1 RETURNING *`,
        [run.payroll_id, totals.count, round2(totals.gross), round2(totals.ded), round2(totals.net), round2(totals.gross + totals.employer), JSON.stringify(exceptions)]);
    return updated.rows[0];
}

export async function approvePayroll(client, { companyId, payrollId, userId }) {
    const run = (await client.query(`SELECT * FROM hr_payroll_runs WHERE company_id = $1 AND payroll_id = $2 FOR UPDATE`, [companyId, payrollId])).rows[0];
    if (!run) throw httpError(404, "Payroll run not found");
    if (run.status !== "draft") throw httpError(409, `Payroll run is already ${run.status}`);
    const settings = await getSettings(client, companyId);
    const today = todayIn(settings.timezone, boundaryMinutes(settings));
    if (toYmd(run.period_end) >= today) throw httpError(409, "The period is not over yet; approve after the last day has passed");
    if (settings.payroll_enforce_maker_checker && run.generated_by != null && run.generated_by === userId) {
        throw httpError(403, "Payroll must be approved by someone other than the person who generated it");
    }
    if (!run.employee_count) throw httpError(409, "The run has no employees");
    const errors = (run.exceptions ?? []).filter((e) => e.severity === "error");
    if (errors.length) throw httpError(409, `Resolve ${errors.length} payroll error(s) first (see exceptions) and regenerate`, { exceptions: errors });

    await client.query(
        `UPDATE hr_attendance SET is_locked = TRUE, payroll_id = $2
          WHERE company_id = $1 AND attendance_date BETWEEN $3 AND $4 AND payroll_id IS NULL
            AND employee_id IN (SELECT employee_id FROM hr_payroll_items WHERE payroll_id = $2)`,
        [companyId, payrollId, run.period_start, run.period_end]);

    const loanLines = await client.query(
        `SELECT l.ref_id AS loan_id, l.amount, i.payroll_item_id FROM hr_payroll_item_lines l
           JOIN hr_payroll_items i ON i.payroll_item_id = l.payroll_item_id WHERE i.payroll_id = $1 AND l.source = 'loan'`, [payrollId]);
    for (const l of loanLines.rows) {
        await client.query(`INSERT INTO hr_loan_repayments (company_id, loan_id, payroll_item_id, amount) VALUES ($1,$2,$3,$4)`, [companyId, l.loan_id, l.payroll_item_id, l.amount]);
        await client.query(
            `UPDATE hr_loans SET balance = GREATEST(0, balance - $2), status = CASE WHEN balance - $2 <= 0 THEN 'closed' ELSE status END, updated_at = CURRENT_TIMESTAMP WHERE loan_id = $1`,
            [l.loan_id, l.amount]);
    }
    const r = await client.query(
        `UPDATE hr_payroll_runs SET status = 'approved', approved_by = $2, approved_at = CURRENT_TIMESTAMP, updated_at = CURRENT_TIMESTAMP WHERE payroll_id = $1 RETURNING *`,
        [payrollId, userId]);
    await notify(client, {
        companyId, userIds: await usersWithPermission(client, companyId, "hr_payroll:pay"), category: "payroll", severity: "action",
        title: `Payroll ${run.period_year}-${String(run.period_month).padStart(2, "0")} approved`, body: `Net payable ${r.rows[0].total_net}`,
        refType: "payroll", refId: payrollId, dedupeKey: `payroll-approved:${payrollId}`,
    });
    return r.rows[0];
}

export async function cancelPayroll(client, { companyId, payrollId, userId }) {
    const run = (await client.query(`SELECT * FROM hr_payroll_runs WHERE company_id = $1 AND payroll_id = $2 FOR UPDATE`, [companyId, payrollId])).rows[0];
    if (!run) throw httpError(404, "Payroll run not found");
    if (!["draft", "approved"].includes(run.status)) throw httpError(409, `A ${run.status} payroll run cannot be cancelled`);
    const paid = await client.query(
        `SELECT 1 FROM hr_payroll_payments p JOIN hr_payroll_items i ON i.payroll_item_id = p.payroll_item_id
          WHERE i.payroll_id = $1 AND p.status = 'paid' LIMIT 1`, [payrollId]);
    if (paid.rows.length) throw httpError(409, "Payments exist against this run; reverse them before cancelling");
    await releaseClaims(client, companyId, payrollId);
    return (await client.query(
        `UPDATE hr_payroll_runs SET status = 'cancelled', cancelled_by = $2, cancelled_at = CURRENT_TIMESTAMP, updated_at = CURRENT_TIMESTAMP WHERE payroll_id = $1 RETURNING *`,
        [payrollId, userId])).rows[0];
}

// ---------------------------------------------------------------------------
// Payments
// ---------------------------------------------------------------------------

async function refreshItemAndRun(client, companyId, payrollItemId) {
    const it = (await client.query(
        `UPDATE hr_payroll_items i SET
            paid_amount = COALESCE((SELECT SUM(amount) FROM hr_payroll_payments p WHERE p.payroll_item_id = i.payroll_item_id AND p.status = 'paid'), 0)
          WHERE payroll_item_id = $1 RETURNING payroll_id, net_pay, paid_amount`, [payrollItemId])).rows[0];
    const status = num(it.paid_amount) <= 0 ? "unpaid" : num(it.paid_amount) >= num(it.net_pay) ? "paid" : "partial";
    await client.query(`UPDATE hr_payroll_items SET payment_status = $2 WHERE payroll_item_id = $1`, [payrollItemId, status]);
    const open = await client.query(`SELECT 1 FROM hr_payroll_items WHERE payroll_id = $1 AND payment_status <> 'paid' AND net_pay > 0 LIMIT 1`, [it.payroll_id]);
    await client.query(
        `UPDATE hr_payroll_runs SET status = $2, updated_at = CURRENT_TIMESTAMP WHERE payroll_id = $1 AND status IN ('approved','paid')`,
        [it.payroll_id, open.rows.length ? "approved" : "paid"]);
    return status;
}

export async function recordPayment(client, { companyId, payrollItemId, amount, paidOn = null, mode = "bank_transfer", referenceNo = null, userId }) {
    const item = (await client.query(
        `SELECT i.*, r.status AS run_status FROM hr_payroll_items i JOIN hr_payroll_runs r ON r.payroll_id = i.payroll_id
          WHERE i.company_id = $1 AND i.payroll_item_id = $2 FOR UPDATE OF i`, [companyId, payrollItemId])).rows[0];
    if (!item) throw httpError(404, "Payroll item not found");
    if (!["approved", "paid"].includes(item.run_status)) throw httpError(409, "Payments can only be recorded against an approved payroll run");
    const due = round2(num(item.net_pay) - num(item.paid_amount));
    const pay = amount == null ? due : round2(Number(amount));
    if (!(pay > 0)) throw httpError(400, due <= 0 ? "Nothing is due on this payslip" : "amount must be greater than zero");
    if (pay > due + 0.001) throw httpError(409, `Amount exceeds the ${due} still due`);
    const r = await client.query(
        `INSERT INTO hr_payroll_payments (company_id, payroll_item_id, amount, paid_on, mode, reference_no, created_by)
         VALUES ($1,$2,$3,COALESCE($4, CURRENT_DATE),$5,$6,$7) RETURNING *`, [companyId, payrollItemId, pay, paidOn, mode, referenceNo, userId]);
    await refreshItemAndRun(client, companyId, payrollItemId);
    return r.rows[0];
}

/** Pays every outstanding payslip of a run in one go (e.g. after the bank file is processed). */
export async function payAll(client, { companyId, payrollId, paidOn = null, mode = "bank_transfer", referenceNo = null, userId }) {
    const items = (await client.query(
        `SELECT payroll_item_id FROM hr_payroll_items WHERE company_id = $1 AND payroll_id = $2 AND net_pay > paid_amount ORDER BY payroll_item_id`, [companyId, payrollId])).rows;
    let count = 0;
    for (const i of items) {
        await recordPayment(client, { companyId, payrollItemId: i.payroll_item_id, amount: null, paidOn, mode, referenceNo, userId });
        count++;
    }
    return { paid: count };
}

export async function reversePayment(client, { companyId, paymentId, reason, userId }) {
    const p = (await client.query(`SELECT * FROM hr_payroll_payments WHERE company_id = $1 AND payment_id = $2 FOR UPDATE`, [companyId, paymentId])).rows[0];
    if (!p) throw httpError(404, "Payment not found");
    if (p.status !== "paid") throw httpError(409, "Payment is already reversed");
    if (!reason) throw httpError(400, "A reversal reason is required");
    await client.query(
        `UPDATE hr_payroll_payments SET status = 'reversed', reversed_by = $3, reversed_at = CURRENT_TIMESTAMP, reversal_reason = $4 WHERE company_id = $1 AND payment_id = $2`,
        [companyId, paymentId, userId, reason]);
    await refreshItemAndRun(client, companyId, p.payroll_item_id);
    return { ok: true };
}

// ---------------------------------------------------------------------------
// Automation entry point
// ---------------------------------------------------------------------------

/** Generates last month's draft on the configured day if nobody has yet. */
export async function autoGeneratePayroll(client, companyId, today) {
    const settings = await getSettings(client, companyId);
    if (!settings.payroll_auto_generate) return { skipped: "disabled" };
    const day = Number(today.slice(8, 10));
    if (day < Number(settings.payroll_generate_day)) return { skipped: "before generate day" };
    const prev = addMonths(Number(today.slice(0, 4)), Number(today.slice(5, 7)), -1);
    const exists = await client.query(
        `SELECT payroll_id FROM hr_payroll_runs WHERE company_id = $1 AND period_year = $2 AND period_month = $3 AND status <> 'cancelled'`,
        [companyId, prev.year, prev.month]);
    if (exists.rows.length) return { skipped: "already exists", payrollId: exists.rows[0].payroll_id };
    const run = await generatePayroll(client, { companyId, year: prev.year, month: prev.month, userId: null, mode: "auto" });
    await notify(client, {
        companyId, userIds: await usersWithPermission(client, companyId, "hr_payroll:approve"), category: "payroll", severity: "action",
        title: `Draft payroll ready: ${prev.year}-${String(prev.month).padStart(2, "0")}`,
        body: `${run.employee_count} employees, net ${run.total_net}. Review the exceptions and approve.`, refType: "payroll", refId: run.payroll_id,
        dedupeKey: `payroll-draft:${run.payroll_id}`,
    });
    return { generated: run.payroll_id, employees: run.employee_count };
}
