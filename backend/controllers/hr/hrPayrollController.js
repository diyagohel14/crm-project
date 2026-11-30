// controllers/hr/hrPayrollController.js
//
// Payroll runs, payslips (JSON + PDF), payments, adjustments, loans and exits.

import { httpError } from "../../services/crmService.js";
import { addDays, isYmd, toYmd } from "../../services/hr/hrDates.js";
import {
    approvePayroll, cancelPayroll, generatePayroll, payAll, recordPayment, reversePayment,
} from "../../services/hr/hrPayrollService.js";
import {
    cancelExit, finalizeSettlement, recomputeSettlement, requestExit, reviewExit,
} from "../../services/hr/hrExitService.js";
import { getSettings } from "../../services/hr/hrCommon.js";
import { decrypt } from "../../utils/crypto.js";
import { buildPayslipPdf } from "../../services/payslipPdfService.js";
import { created, hr, paging, positiveInt } from "../../services/hr/hrContext.js";

const NAME = `NULLIF(TRIM(CONCAT_WS(' ', e.first_name, e.last_name)), '')`;
const PAYMENT_MODES = ["bank_transfer", "cash", "cheque", "upi", "other"];

// ---------------------------------------------------------------------------
// Runs
// ---------------------------------------------------------------------------

export const listPayrollRuns = hr(async (c) => {
    const r = await c.pool.query(
        `SELECT r.*, (SELECT COALESCE(SUM(paid_amount), 0) FROM hr_payroll_items i WHERE i.payroll_id = r.payroll_id) AS total_paid
           FROM hr_payroll_runs r WHERE r.company_id = $1 ORDER BY r.period_year DESC, r.period_month DESC, r.payroll_id DESC LIMIT 60`, [c.companyId]);
    return { payroll_runs: r.rows };
});

export const generatePayrollHandler = hr(async (c) => {
    const year = Number(c.body.year);
    const month = Number(c.body.month);
    const run = await c.tx(async (client) => {
        const row = await generatePayroll(client, { companyId: c.companyId, year, month, userId: c.userId, mode: "manual" });
        await c.audit(client, { page: "Payroll", table: "hr_payroll_runs", id: row.payroll_id, action: "GENERATE", description: `Payroll ${year}-${month} generated` });
        return row;
    });
    return created({ payroll_run: run });
});

export const getPayrollRun = hr(async (c) => {
    const id = positiveInt(c.params.payrollId, "payrollId");
    const run = (await c.pool.query(`SELECT * FROM hr_payroll_runs WHERE company_id = $1 AND payroll_id = $2`, [c.companyId, id])).rows[0];
    if (!run) throw httpError(404, "Payroll run not found");
    const items = await c.pool.query(
        `SELECT i.*, e.employee_code, ${NAME} AS employee_name, d.department_name
           FROM hr_payroll_items i JOIN hr_employees e ON e.employee_id = i.employee_id LEFT JOIN departments d ON d.department_id = e.department_id
          WHERE i.company_id = $1 AND i.payroll_id = $2 ORDER BY e.employee_code`, [c.companyId, id]);
    return { payroll_run: run, items: items.rows };
});

export const approvePayrollHandler = hr(async (c) => c.tx(async (client) => {
    const id = positiveInt(c.params.payrollId, "payrollId");
    const run = await approvePayroll(client, { companyId: c.companyId, payrollId: id, userId: c.userId });
    await c.audit(client, { page: "Payroll", table: "hr_payroll_runs", id, action: "APPROVE", description: "Payroll approved and attendance locked" });
    return { payroll_run: run };
}));

export const cancelPayrollHandler = hr(async (c) => c.tx(async (client) => {
    const id = positiveInt(c.params.payrollId, "payrollId");
    const run = await cancelPayroll(client, { companyId: c.companyId, payrollId: id, userId: c.userId });
    await c.audit(client, { page: "Payroll", table: "hr_payroll_runs", id, action: "CANCEL", description: "Payroll cancelled" });
    return { payroll_run: run };
}));

/** Bank advice for an approved run: one row per employee with the amount still due. */
export const bankAdvice = hr(async (c, res) => {
    const id = positiveInt(c.params.payrollId, "payrollId");
    const run = (await c.pool.query(`SELECT status, period_year, period_month FROM hr_payroll_runs WHERE company_id = $1 AND payroll_id = $2`, [c.companyId, id])).rows[0];
    if (!run) throw httpError(404, "Payroll run not found");
    if (!["approved", "paid"].includes(run.status)) throw httpError(409, "Bank advice is available once the run is approved");
    const r = await c.pool.query(
        `SELECT e.employee_code, ${NAME} AS employee_name, e.bank_name, e.ifsc_code, e.bank_account_enc, (i.net_pay - i.paid_amount) AS amount_due
           FROM hr_payroll_items i JOIN hr_employees e ON e.employee_id = i.employee_id
          WHERE i.company_id = $1 AND i.payroll_id = $2 AND i.net_pay > i.paid_amount ORDER BY e.employee_code`, [c.companyId, id]);
    const rows = r.rows.map(({ bank_account_enc, ...x }) => ({ ...x, bank_account_no: bank_account_enc ? decrypt(bank_account_enc) : null }));
    if (c.query.format === "csv") {
        const esc = (v) => `"${String(v ?? "").replace(/"/g, '""')}"`;
        const head = ["employee_code", "employee_name", "bank_name", "ifsc_code", "bank_account_no", "amount_due"];
        const csv = [head.join(","), ...rows.map((x) => head.map((k) => esc(x[k])).join(","))].join("\n");
        res.setHeader("Content-Type", "text/csv; charset=utf-8");
        res.setHeader("Content-Disposition", `attachment; filename="bank-advice-${run.period_year}-${String(run.period_month).padStart(2, "0")}.csv"`);
        return res.status(200).send(csv);
    }
    return { period: `${run.period_year}-${String(run.period_month).padStart(2, "0")}`, total_due: rows.reduce((t, x) => t + Number(x.amount_due), 0), rows };
});

export const payAllHandler = hr(async (c) => c.tx(async (client) => {
    const id = positiveInt(c.params.payrollId, "payrollId");
    const mode = c.body.mode ?? "bank_transfer";
    if (!PAYMENT_MODES.includes(mode)) throw httpError(400, `mode must be one of ${PAYMENT_MODES.join(", ")}`);
    if (c.body.paid_on && !isYmd(c.body.paid_on)) throw httpError(400, "paid_on must be YYYY-MM-DD");
    const out = await payAll(client, { companyId: c.companyId, payrollId: id, paidOn: c.body.paid_on ?? null, mode, referenceNo: c.body.reference_no ?? null, userId: c.userId });
    await c.audit(client, { page: "Payroll", table: "hr_payroll_payments", id, action: "PAY_ALL", description: `Paid ${out.paid} payslips`, value: out });
    return out;
}));

// ---------------------------------------------------------------------------
// Payslips
// ---------------------------------------------------------------------------

async function loadPayslip(c, itemId) {
    const it = (await c.pool.query(
        `SELECT i.*, r.period_year, r.period_month, r.status AS run_status, e.employee_code, ${NAME} AS employee_name, e.joining_date, e.pan_no, e.uan_no,
                e.bank_account_enc, d.department_name, g.designation_name
           FROM hr_payroll_items i JOIN hr_payroll_runs r ON r.payroll_id = i.payroll_id JOIN hr_employees e ON e.employee_id = i.employee_id
           LEFT JOIN departments d ON d.department_id = e.department_id LEFT JOIN designations g ON g.designation_id = e.designation_id
          WHERE i.company_id = $1 AND i.payroll_item_id = $2`, [c.companyId, itemId])).rows[0];
    if (!it) throw httpError(404, "Payslip not found");
    // an employee can read their own payslip; everyone else needs the payroll permission and visibility
    const mine = it.employee_id === (await c.selfId());
    if (!mine) { await c.require("hr_payroll:view"); await c.assertVisible(it.employee_id); }
    else if (!(await c.can("hr_payroll:view"))) await c.require("hr_self:access");
    if (!["approved", "paid"].includes(it.run_status) && mine && !(await c.can("hr_payroll:view"))) throw httpError(409, "Your payslip is available once payroll is approved");

    const lines = (await c.pool.query(`SELECT * FROM hr_payroll_item_lines WHERE payroll_item_id = $1 ORDER BY sort_order, line_id`, [itemId])).rows;
    const payments = (await c.pool.query(`SELECT payment_id, amount, paid_on, mode, reference_no, status FROM hr_payroll_payments WHERE payroll_item_id = $1 ORDER BY payment_id`, [itemId])).rows;
    const pick = (t) => lines.filter((l) => l.line_type === t).map((l) => ({ code: l.code, name: l.name, amount: Number(l.amount), full_amount: l.full_amount == null ? null : Number(l.full_amount), is_statutory: l.is_statutory, source: l.source }));
    const acct = it.bank_account_enc ? decrypt(it.bank_account_enc) : null;
    return {
        payroll_item_id: it.payroll_item_id, payroll_id: it.payroll_id, period_year: it.period_year, period_month: it.period_month, run_status: it.run_status,
        employee: {
            employee_id: it.employee_id, employee_code: it.employee_code, name: it.employee_name, department: it.department_name, designation: it.designation_name,
            joining_date: toYmd(it.joining_date), pan_no: it.pan_no, uan_no: it.uan_no, bank_account_masked: acct ? `${"*".repeat(Math.max(0, acct.length - 4))}${acct.slice(-4)}` : null,
        },
        pay_basis: it.pay_basis, period_days: Number(it.period_days), payable_days: Number(it.payable_days), lop_days: Number(it.lop_days),
        present_days: Number(it.present_days), paid_leave_days: Number(it.paid_leave_days), late_marks: it.late_marks, overtime_hours: Number(it.overtime_hours),
        earnings: pick("earning"), deductions: pick("deduction"), employer_contributions: pick("employer"),
        gross_earnings: Number(it.gross_earnings), total_deductions: Number(it.total_deductions), net_pay: Number(it.net_pay),
        paid_amount: Number(it.paid_amount), payment_status: it.payment_status, payments, warnings: it.warnings,
    };
}

export const getPayslip = hr(async (c) => ({ payslip: await loadPayslip(c, positiveInt(c.params.itemId, "itemId")) }));

export const getPayslipPdf = hr(async (c, res) => {
    const slip = await loadPayslip(c, positiveInt(c.params.itemId, "itemId"));
    const company = (await c.pool.query(`SELECT company_name, address_line1 AS address FROM tbl_company_profile WHERE company_id = $1 LIMIT 1`, [c.companyId])).rows[0] ?? { company_name: "" };
    const pdf = await buildPayslipPdf(slip, company);
    res.setHeader("Content-Type", "application/pdf");
    res.setHeader("Content-Disposition", `inline; filename="payslip-${slip.employee.employee_code.replace(/[^\w-]/g, "_")}-${slip.period_year}-${String(slip.period_month).padStart(2, "0")}.pdf"`);
    res.status(200).send(pdf);
});

export const myPayslips = hr(async (c) => {
    const me = await c.requireSelf();
    const r = await c.pool.query(
        `SELECT i.payroll_item_id, r.period_year, r.period_month, i.gross_earnings, i.total_deductions, i.net_pay, i.payment_status
           FROM hr_payroll_items i JOIN hr_payroll_runs r ON r.payroll_id = i.payroll_id
          WHERE i.company_id = $1 AND i.employee_id = $2 AND r.status IN ('approved','paid') ORDER BY r.period_year DESC, r.period_month DESC LIMIT 36`, [c.companyId, me.employee_id]);
    return { payslips: r.rows };
});

// ---------------------------------------------------------------------------
// Payments
// ---------------------------------------------------------------------------

export const recordPaymentHandler = hr(async (c) => c.tx(async (client) => {
    const id = positiveInt(c.params.itemId, "itemId");
    const mode = c.body.mode ?? "bank_transfer";
    if (!PAYMENT_MODES.includes(mode)) throw httpError(400, `mode must be one of ${PAYMENT_MODES.join(", ")}`);
    if (c.body.paid_on && !isYmd(c.body.paid_on)) throw httpError(400, "paid_on must be YYYY-MM-DD");
    const row = await recordPayment(client, { companyId: c.companyId, payrollItemId: id, amount: c.body.amount ?? null, paidOn: c.body.paid_on ?? null, mode, referenceNo: c.body.reference_no ?? null, userId: c.userId });
    await c.audit(client, { page: "Payroll", table: "hr_payroll_payments", id: row.payment_id, action: "PAY", description: `Payment of ${row.amount} recorded` });
    return created({ payment: row });
}));

export const reversePaymentHandler = hr(async (c) => c.tx(async (client) => {
    const id = positiveInt(c.params.paymentId, "paymentId");
    const out = await reversePayment(client, { companyId: c.companyId, paymentId: id, reason: String(c.body.reason ?? "").trim(), userId: c.userId });
    await c.audit(client, { page: "Payroll", table: "hr_payroll_payments", id, action: "REVERSE", description: `Payment reversed: ${c.body.reason}` });
    return out;
}));

// ---------------------------------------------------------------------------
// Adjustments and loans
// ---------------------------------------------------------------------------

export const listAdjustments = hr(async (c) => {
    const params = [c.companyId];
    const where = ["a.company_id = $1"];
    for (const [q, col] of [["status", "a.status"], ["employee_id", "a.employee_id"], ["year", "a.period_year"], ["month", "a.period_month"]]) {
        if (c.query[q]) { params.push(c.query[q]); where.push(`${col} = $${params.length}`); }
    }
    const r = await c.pool.query(
        `SELECT a.*, e.employee_code, ${NAME} AS employee_name FROM hr_payroll_adjustments a JOIN hr_employees e ON e.employee_id = a.employee_id
          WHERE ${where.join(" AND ")} ORDER BY a.created_at DESC LIMIT 500`, params);
    return { adjustments: r.rows };
});

export const createAdjustment = hr(async (c) => {
    const b = c.body;
    const empId = positiveInt(b.employee_id, "employee_id");
    const year = Number(b.period_year);
    const month = Number(b.period_month);
    const amount = Number(b.amount);
    if (!Number.isInteger(year) || !Number.isInteger(month) || month < 1 || month > 12) throw httpError(400, "period_year and period_month are required");
    if (!["earning", "deduction"].includes(b.adjustment_type)) throw httpError(400, "adjustment_type must be earning or deduction");
    if (!(amount > 0)) throw httpError(400, "amount must be greater than zero");
    const label = String(b.label ?? "").trim();
    if (!label) throw httpError(400, "label is required");
    const locked = await c.pool.query(`SELECT 1 FROM hr_payroll_runs WHERE company_id = $1 AND period_year = $2 AND period_month = $3 AND status IN ('approved','paid')`, [c.companyId, year, month]);
    if (locked.rows.length) throw httpError(409, "That month's payroll is already approved; add the adjustment to the next open month");
    const r = await c.pool.query(
        `INSERT INTO hr_payroll_adjustments (company_id, employee_id, period_year, period_month, adjustment_type, code, label, amount, created_by)
         SELECT $1, e.employee_id, $3, $4, $5, $6, $7, $8, $9 FROM hr_employees e WHERE e.company_id = $1 AND e.employee_id = $2 AND e.is_deleted = FALSE RETURNING *`,
        [c.companyId, empId, year, month, b.adjustment_type, String(b.code ?? "ADJ").slice(0, 30), label.slice(0, 120), amount, c.userId]);
    if (!r.rows.length) throw httpError(404, "Employee not found");
    return created({ adjustment: r.rows[0] });
});

export const cancelAdjustment = hr(async (c) => {
    const r = await c.pool.query(
        `UPDATE hr_payroll_adjustments SET status = 'cancelled' WHERE company_id = $1 AND adjustment_id = $2 AND status = 'pending' RETURNING *`,
        [c.companyId, positiveInt(c.params.adjustmentId, "adjustmentId")]);
    if (!r.rows.length) throw httpError(409, "Only a pending adjustment can be cancelled");
    return { adjustment: r.rows[0] };
});

export const listLoans = hr(async (c) => {
    const scope = await c.scope();
    const params = [c.companyId];
    const where = ["l.company_id = $1"];
    if (scope) { params.push(scope); where.push(`l.employee_id = ANY($${params.length}::int[])`); }
    if (c.query.status) { params.push(c.query.status); where.push(`l.status = $${params.length}`); }
    if (c.query.employee_id) { params.push(positiveInt(c.query.employee_id, "employee_id")); where.push(`l.employee_id = $${params.length}`); }
    const r = await c.pool.query(
        `SELECT l.*, e.employee_code, ${NAME} AS employee_name FROM hr_loans l JOIN hr_employees e ON e.employee_id = l.employee_id
          WHERE ${where.join(" AND ")} ORDER BY l.created_at DESC LIMIT 500`, params);
    return { loans: r.rows };
});

export const createLoan = hr(async (c) => {
    const b = c.body;
    const empId = positiveInt(b.employee_id, "employee_id");
    const principal = Number(b.principal);
    const installment = Number(b.installment_amount);
    if (!(principal > 0)) throw httpError(400, "principal must be greater than zero");
    if (!(installment > 0) || installment > principal) throw httpError(400, "installment_amount must be above zero and not exceed the principal");
    const year = Number(b.start_year);
    const month = Number(b.start_month);
    if (!Number.isInteger(year) || !Number.isInteger(month) || month < 1 || month > 12) throw httpError(400, "start_year and start_month are required");
    const loanType = b.loan_type ?? "advance";
    if (!["advance", "loan"].includes(loanType)) throw httpError(400, "loan_type must be advance or loan");
    const r = await c.pool.query(
        `INSERT INTO hr_loans (company_id, employee_id, loan_type, principal, installment_amount, balance, start_year, start_month, reason, created_by)
         SELECT $1, e.employee_id, $3, $4, $5, $4, $6, $7, $8, $9 FROM hr_employees e
          WHERE e.company_id = $1 AND e.employee_id = $2 AND e.is_deleted = FALSE AND e.status <> 'exited' RETURNING *`,
        [c.companyId, empId, loanType, principal, installment, year, month, b.reason ?? null, c.userId]);
    if (!r.rows.length) throw httpError(404, "Employee not found or has exited");
    return created({ loan: r.rows[0] });
});

export const cancelLoan = hr(async (c) => {
    const r = await c.pool.query(
        `UPDATE hr_loans SET status = 'cancelled', updated_at = CURRENT_TIMESTAMP WHERE company_id = $1 AND loan_id = $2 AND status = 'active' AND balance = principal RETURNING *`,
        [c.companyId, positiveInt(c.params.loanId, "loanId")]);
    if (!r.rows.length) throw httpError(409, "Only an active loan with no instalment recovered yet can be cancelled");
    return { loan: r.rows[0] };
});

// ---------------------------------------------------------------------------
// Exits
// ---------------------------------------------------------------------------

export const listExits = hr(async (c) => {
    const scope = await c.scope();
    const params = [c.companyId];
    const where = ["x.company_id = $1"];
    if (scope) { params.push(scope); where.push(`x.employee_id = ANY($${params.length}::int[])`); }
    if (c.query.status) { params.push(c.query.status); where.push(`x.status = $${params.length}`); }
    const { limit, offset } = paging(c.query, 100);
    params.push(limit, offset);
    const r = await c.pool.query(
        `SELECT x.*, e.employee_code, ${NAME} AS employee_name FROM hr_exits x JOIN hr_employees e ON e.employee_id = x.employee_id
          WHERE ${where.join(" AND ")} ORDER BY x.created_at DESC LIMIT $${params.length - 1} OFFSET $${params.length}`, params);
    return { exits: r.rows, limit, offset };
});

export const createExit = hr(async (c) => {
    const b = c.body;
    const empId = await c.actingEmployee(b.employee_id, "hr_exit:manage");
    return created({
        exit: await c.tx(async (client) => {
            const row = await requestExit(client, {
                companyId: c.companyId, employeeId: empId, exitType: b.exit_type ?? "resignation", requestDate: b.request_date ?? null,
                lastWorkingDate: b.last_working_date ?? null, noticeDays: b.notice_days ?? null, reason: b.reason ?? null, requestedBy: c.userId,
            });
            await c.audit(client, { page: "Exits", table: "hr_exits", id: row.exit_id, action: "CREATE", description: `Exit requested (${row.exit_type})` });
            return row;
        }),
    });
});

export const reviewExitHandler = hr(async (c) => c.tx(async (client) => {
    const id = positiveInt(c.params.exitId, "exitId");
    const row = await reviewExit(client, { companyId: c.companyId, exitId: id, decision: c.body.decision, reviewedBy: c.userId, remarks: c.body.remarks ?? null, lastWorkingDate: c.body.last_working_date ?? null });
    await c.audit(client, { page: "Exits", table: "hr_exits", id, action: String(c.body.decision).toUpperCase(), description: `Exit ${c.body.decision}` });
    return { exit: row };
}));

export const recomputeSettlementHandler = hr(async (c) => c.tx(async (client) => ({
    exit: await recomputeSettlement(client, { companyId: c.companyId, exitId: positiveInt(c.params.exitId, "exitId"), userId: c.userId }),
})));

export const finalizeSettlementHandler = hr(async (c) => c.tx(async (client) => {
    const id = positiveInt(c.params.exitId, "exitId");
    const row = await finalizeSettlement(client, { companyId: c.companyId, exitId: id });
    await c.audit(client, { page: "Exits", table: "hr_exits", id, action: "FINALIZE", description: "Settlement finalized" });
    return { exit: row };
}));

export const cancelExitHandler = hr(async (c) => c.tx(async (client) => {
    const id = positiveInt(c.params.exitId, "exitId");
    const row = await cancelExit(client, { companyId: c.companyId, exitId: id });
    await c.audit(client, { page: "Exits", table: "hr_exits", id, action: "CANCEL", description: "Exit cancelled" });
    return { exit: row };
}));

export { addDays, getSettings };
