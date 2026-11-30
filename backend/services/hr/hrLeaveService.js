// services/hr/hrLeaveService.js
//
// Leave: apply -> (auto) approve -> ledger -> attendance, plus the yearly
// accrual / carry-forward automation. hr_leave_ledger is the source of truth;
// hr_leave_balances is a cache recomputed from it after every posting.
// Every function takes a pg client so callers control the transaction.

import { addDays, round2, toYmd, todayIn } from "./hrDates.js";
import {
    boundaryMinutes, getSettings, httpError, loadCalendar, notifyApprovers, notify,
} from "./hrCommon.js";
import {
    capToMaxBalance, countLeaveDays, dueAccruals, leaveYearOf, splitByLeaveYear, yearEndRollover,
} from "./hrLeaveEngine.js";

const num = (v) => Number(v ?? 0);

export async function recomputeBalance(db, companyId, employeeId, leaveTypeId, year) {
    const r = await db.query(
        `SELECT
            COALESCE(SUM(days) FILTER (WHERE entry_type IN ('opening','carry_forward')), 0) AS opening,
            COALESCE(SUM(days) FILTER (WHERE entry_type IN ('accrual','comp_off')), 0)       AS accrued,
            COALESCE(SUM(days) FILTER (WHERE entry_type = 'adjustment'), 0)                 AS adjusted,
            COALESCE(-SUM(days) FILTER (WHERE entry_type IN ('used','restored')), 0)        AS used,
            COALESCE(-SUM(days) FILTER (WHERE entry_type IN ('lapse','encash')), 0)         AS lapsed,
            COALESCE(SUM(days), 0)                                                          AS available
           FROM hr_leave_ledger
          WHERE company_id = $1 AND employee_id = $2 AND leave_type_id = $3 AND leave_year = $4`,
        [companyId, employeeId, leaveTypeId, year]
    );
    const b = r.rows[0];
    await db.query(
        `INSERT INTO hr_leave_balances
           (company_id, employee_id, leave_type_id, leave_year, opening_days, accrued_days, adjusted_days, used_days, lapsed_days, available_days)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
         ON CONFLICT (company_id, employee_id, leave_type_id, leave_year)
         DO UPDATE SET opening_days = EXCLUDED.opening_days, accrued_days = EXCLUDED.accrued_days,
                       adjusted_days = EXCLUDED.adjusted_days, used_days = EXCLUDED.used_days,
                       lapsed_days = EXCLUDED.lapsed_days, available_days = EXCLUDED.available_days, updated_at = CURRENT_TIMESTAMP`,
        [companyId, employeeId, leaveTypeId, year, b.opening, b.accrued, b.adjusted, b.used, b.lapsed, b.available]
    );
    return round2(num(b.available));
}

export async function availableBalance(db, companyId, employeeId, leaveTypeId, year) {
    const r = await db.query(
        `SELECT COALESCE(SUM(days), 0) AS available FROM hr_leave_ledger
          WHERE company_id = $1 AND employee_id = $2 AND leave_type_id = $3 AND leave_year = $4`,
        [companyId, employeeId, leaveTypeId, year]
    );
    return round2(num(r.rows[0].available));
}

/**
 * Appends one ledger entry (idempotent on entryKey) and refreshes the balance.
 * @returns {Promise<boolean>} true when a new row was written
 */
export async function postLedger(db, { companyId, employeeId, leaveTypeId, year, entryType, days, entryKey = null, leaveId = null, remarks = null, userId = null }) {
    const ins = await db.query(
        `INSERT INTO hr_leave_ledger (company_id, employee_id, leave_type_id, leave_year, entry_type, days, entry_key, leave_id, remarks, created_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
         ON CONFLICT (company_id, entry_key) WHERE entry_key IS NOT NULL DO NOTHING
         RETURNING ledger_id`,
        [companyId, employeeId, leaveTypeId, year, entryType, days, entryKey, leaveId, remarks, userId]
    );
    if (ins.rows.length) await recomputeBalance(db, companyId, employeeId, leaveTypeId, year);
    return ins.rows.length > 0;
}

/** Manual HR adjustment (positive or negative). */
export async function adjustBalance(db, { companyId, employeeId, leaveTypeId, year, days, remarks, userId }) {
    if (!Number.isFinite(days) || days === 0) throw httpError(400, "days must be a non-zero number");
    await postLedger(db, { companyId, employeeId, leaveTypeId, year, entryType: "adjustment", days, remarks: remarks ?? "Manual adjustment", userId });
    return availableBalance(db, companyId, employeeId, leaveTypeId, year);
}

// ---------------------------------------------------------------------------
// Accrual + year-end rollover (daily automation)
// ---------------------------------------------------------------------------

/**
 * Posts every accrual that is due for the given employees (default: all active)
 * and rolls last year's balances forward. Safe to run any number of times.
 * @returns {{accrualsPosted:number, rollovers:number}}
 */
export async function runLeaveAccruals(client, companyId, { today, employeeIds = null } = {}) {
    const settings = await getSettings(client, companyId);
    const startMonth = Number(settings.leave_year_start_month);
    const year = leaveYearOf(today, startMonth);

    const types = (await client.query(
        `SELECT * FROM hr_leave_types WHERE company_id = $1 AND is_active = TRUE`, [companyId])).rows;
    const emps = (await client.query(
        `SELECT employee_id, joining_date, exit_date, gender FROM hr_employees
          WHERE company_id = $1 AND is_deleted = FALSE AND status <> 'exited'
            AND ($2::int[] IS NULL OR employee_id = ANY($2))`,
        [companyId, employeeIds])).rows;

    let accrualsPosted = 0;
    let rollovers = 0;
    for (const e of emps) {
        const joining = toYmd(e.joining_date);
        const exit = e.exit_date ? toYmd(e.exit_date) : null;
        for (const t of types) {
            if (!t.tracks_balance || t.is_comp_off) continue;
            if (t.gender_restriction && e.gender !== t.gender_restriction) continue;

            // 1. roll the previous leave year forward once
            const prevYear = year - 1;
            const rolloverKey = `rollover:${t.leave_type_id}:${e.employee_id}:${prevYear}`;
            const had = await client.query(
                `SELECT 1 FROM hr_leave_ledger WHERE company_id = $1 AND employee_id = $2 AND leave_type_id = $3 AND leave_year = $4 LIMIT 1`,
                [companyId, e.employee_id, t.leave_type_id, prevYear]);
            if (had.rows.length) {
                const avail = await availableBalance(client, companyId, e.employee_id, t.leave_type_id, prevYear);
                const { carry, lapse } = yearEndRollover(t, avail);
                if (await postLedger(client, { companyId, employeeId: e.employee_id, leaveTypeId: t.leave_type_id, year: prevYear,
                    entryType: "lapse", days: -(carry + lapse), entryKey: `${rolloverKey}:out`, remarks: `Year-end ${prevYear}` })) {
                    if (carry > 0) {
                        await postLedger(client, { companyId, employeeId: e.employee_id, leaveTypeId: t.leave_type_id, year,
                            entryType: "carry_forward", days: carry, entryKey: `${rolloverKey}:in`, remarks: `Carried from ${prevYear}` });
                    }
                    rollovers++;
                }
            }

            // 2. accruals for this leave year
            const due = dueAccruals({ type: t, joiningDate: joining, exitDate: exit, year, startMonth, today });
            for (const a of due) {
                // entry_key is unique per company, so it must name the employee too
                const entryKey = `${a.key}:e${e.employee_id}`;
                const exists = await client.query(
                    `SELECT 1 FROM hr_leave_ledger WHERE company_id = $1 AND entry_key = $2`, [companyId, entryKey]);
                if (exists.rows.length) continue;
                const current = await availableBalance(client, companyId, e.employee_id, t.leave_type_id, year);
                const credit = capToMaxBalance(t, current, a.days);
                if (await postLedger(client, { companyId, employeeId: e.employee_id, leaveTypeId: t.leave_type_id, year,
                    entryType: "accrual", days: credit, entryKey, remarks: credit < a.days ? `${a.remarks} (capped at max balance)` : a.remarks })) {
                    accrualsPosted++;
                }
            }
        }
    }
    return { accrualsPosted, rollovers };
}

// ---------------------------------------------------------------------------
// Apply / decide / cancel
// ---------------------------------------------------------------------------

async function loadEmployee(client, companyId, employeeId) {
    const r = await client.query(
        `SELECT employee_id, first_name, last_name, gender, joining_date, exit_date, status, branch_id, user_id, reporting_manager_id
           FROM hr_employees WHERE company_id = $1 AND employee_id = $2 AND is_deleted = FALSE`,
        [companyId, employeeId]);
    if (!r.rows.length) throw httpError(404, "Employee not found");
    return r.rows[0];
}

/**
 * Creates a leave request after validating every policy rule; auto-approves
 * within the configured limit. `ignoreBackdate` is for HR applying on behalf.
 */
export async function applyLeave(client, { companyId, employeeId, leaveTypeId, start, end, isHalf = false, halfPart = null, reason = null, attachmentKey = null, appliedBy = null, ignoreBackdate = false }) {
    const settings = await getSettings(client, companyId);
    const emp = await loadEmployee(client, companyId, employeeId);
    if (emp.status === "exited") throw httpError(409, "Employee has exited");

    const type = (await client.query(
        `SELECT * FROM hr_leave_types WHERE company_id = $1 AND leave_type_id = $2 AND is_active = TRUE`, [companyId, leaveTypeId])).rows[0];
    if (!type) throw httpError(404, "Leave type not found");
    if (type.gender_restriction && emp.gender !== type.gender_restriction) throw httpError(400, `${type.name} is not available for this employee`);
    if (isHalf) {
        if (!type.half_day_allowed) throw httpError(400, `${type.name} cannot be taken as a half day`);
        if (!["first_half", "second_half"].includes(halfPart)) throw httpError(400, "half_day_part must be first_half or second_half");
        end = start;
    }
    if (end < start) throw httpError(400, "end_date cannot be before start_date");

    const tz = settings.timezone;
    const today = todayIn(tz, boundaryMinutes(settings));
    if (!ignoreBackdate && start < addDays(today, -Number(settings.leave_backdate_days))) {
        throw httpError(400, `Leave can be applied at most ${settings.leave_backdate_days} days back`);
    }
    const joining = toYmd(emp.joining_date);
    if (start < joining) throw httpError(400, "Leave cannot start before the joining date");
    if (type.min_service_days > 0 && addDays(joining, Number(type.min_service_days)) > start) {
        throw httpError(400, `${type.name} needs ${type.min_service_days} days of service`);
    }

    const cal = await loadCalendar(client, companyId, start, end, settings);
    const { days, dates } = countLeaveDays({
        start, end, isHalf, countWeekoffs: type.count_weekoffs, isOffDay: (d) => cal.isOffDay(d, emp.branch_id),
    });
    if (days <= 0) throw httpError(400, "The selected dates are all weekly offs or holidays; no leave is needed");
    if (type.max_consecutive_days != null && days > Number(type.max_consecutive_days)) {
        throw httpError(400, `${type.name} allows at most ${type.max_consecutive_days} consecutive days`);
    }
    if (type.doc_required_after_days != null && days > Number(type.doc_required_after_days) && !attachmentKey) {
        throw httpError(400, `A supporting document is required for ${type.name} longer than ${type.doc_required_after_days} days`);
    }

    // overlap with any pending/approved request (a half day may share a date with the other half)
    const overlap = await client.query(
        `SELECT leave_id, is_half_day, half_day_part FROM hr_leave_requests
          WHERE company_id = $1 AND employee_id = $2 AND status IN ('pending','approved')
            AND start_date <= $4 AND end_date >= $3`,
        [companyId, employeeId, start, end]);
    for (const o of overlap.rows) {
        if (isHalf && o.is_half_day && o.half_day_part !== halfPart) continue;
        throw httpError(409, `Overlaps leave request #${o.leave_id}`);
    }

    // balance: checked per leave year, against what is available now
    const byYear = splitByLeaveYear(dates, Number(settings.leave_year_start_month));
    if (type.tracks_balance && !type.allow_negative) {
        for (const [yr, d] of byYear) {
            const avail = await availableBalance(client, companyId, employeeId, leaveTypeId, yr);
            if (avail < d) throw httpError(409, `Insufficient ${type.name} balance for ${yr}: ${avail} available, ${d} requested`);
        }
    }

    const year = leaveYearOf(start, Number(settings.leave_year_start_month));
    const ins = await client.query(
        `INSERT INTO hr_leave_requests
           (company_id, employee_id, leave_type_id, start_date, end_date, is_half_day, half_day_part, total_days, leave_year, reason, attachment_key, applied_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) RETURNING *`,
        [companyId, employeeId, leaveTypeId, start, end, isHalf, isHalf ? halfPart : null, days, year, reason, attachmentKey, appliedBy]);
    const leave = ins.rows[0];

    const autoMax = Number(settings.leave_auto_approve_max_days);
    if (autoMax > 0 && days <= autoMax && type.tracks_balance) {
        return decideLeave(client, { companyId, leaveId: leave.leave_id, decision: "approved", decidedBy: null, remarks: "Auto-approved by policy", auto: true });
    }

    await notifyApprovers(client, {
        companyId, employeeId, permission: "hr_leave:approve", category: "leave_request", severity: "action",
        title: `Leave request: ${emp.first_name} ${emp.last_name ?? ""}`.trim(),
        body: `${type.name} ${start}${end !== start ? ` to ${end}` : ""} (${days} day${days === 1 ? "" : "s"})`,
        refType: "leave", refId: leave.leave_id, dedupeKey: `leave-request:${leave.leave_id}`,
    });
    return leave;
}

/**
 * Approves or rejects a pending request. Approval posts the ledger and
 * refreshes the affected attendance days (via the injected reprocess callback,
 * which keeps this module free of a circular import).
 */
export async function decideLeave(client, { companyId, leaveId, decision, decidedBy, remarks = null, auto = false, reprocess = null }) {
    const lv = (await client.query(
        `SELECT * FROM hr_leave_requests WHERE company_id = $1 AND leave_id = $2 FOR UPDATE`, [companyId, leaveId])).rows[0];
    if (!lv) throw httpError(404, "Leave request not found");
    if (lv.status !== "pending") throw httpError(409, `Leave request is already ${lv.status}`);
    if (!["approved", "rejected"].includes(decision)) throw httpError(400, "decision must be approved or rejected");

    if (decision === "rejected") {
        await client.query(
            `UPDATE hr_leave_requests SET status = 'rejected', decided_by = $3, decided_at = CURRENT_TIMESTAMP, decision_remarks = $4, updated_at = CURRENT_TIMESTAMP
              WHERE company_id = $1 AND leave_id = $2`, [companyId, leaveId, decidedBy, remarks]);
        await notifyEmployee(client, companyId, lv.employee_id, "leave_decision", `Leave request ${leaveId} rejected`, remarks, leaveId);
        return (await client.query(`SELECT * FROM hr_leave_requests WHERE leave_id = $1`, [leaveId])).rows[0];
    }

    const settings = await getSettings(client, companyId);
    const type = (await client.query(`SELECT * FROM hr_leave_types WHERE leave_type_id = $1`, [lv.leave_type_id])).rows[0];
    const emp = await loadEmployee(client, companyId, lv.employee_id);
    const start = toYmd(lv.start_date);
    const end = toYmd(lv.end_date);
    const cal = await loadCalendar(client, companyId, start, end, settings);
    const { dates } = countLeaveDays({
        start, end, isHalf: lv.is_half_day, countWeekoffs: type.count_weekoffs, isOffDay: (d) => cal.isOffDay(d, emp.branch_id),
    });
    const byYear = splitByLeaveYear(dates, Number(settings.leave_year_start_month));

    if (type.tracks_balance) {
        for (const [yr, d] of byYear) {
            const avail = await availableBalance(client, companyId, lv.employee_id, lv.leave_type_id, yr);
            if (avail < d && !type.allow_negative) {
                throw httpError(409, `Insufficient ${type.name} balance for ${yr}: ${avail} available, ${d} requested`);
            }
        }
        for (const [yr, d] of byYear) {
            await postLedger(client, {
                companyId, employeeId: lv.employee_id, leaveTypeId: lv.leave_type_id, year: yr, entryType: "used", days: -d,
                entryKey: `used:${leaveId}:${yr}`, leaveId, remarks: `${start}${end !== start ? ` to ${end}` : ""}`, userId: decidedBy,
            });
        }
    }

    await client.query(
        `UPDATE hr_leave_requests SET status = 'approved', decided_by = $3, decided_at = CURRENT_TIMESTAMP, decision_remarks = $4,
                auto_approved = $5, updated_at = CURRENT_TIMESTAMP
          WHERE company_id = $1 AND leave_id = $2`, [companyId, leaveId, decidedBy, remarks, auto]);

    const today = todayIn(settings.timezone, boundaryMinutes(settings));
    const through = end < today ? end : addDays(today, -1);
    if (reprocess && start <= through) await reprocess(client, { companyId, employeeIds: [lv.employee_id], from: start, to: through, force: true });

    await notifyEmployee(client, companyId, lv.employee_id, "leave_decision", `Leave request ${leaveId} approved`, remarks, leaveId);
    return (await client.query(`SELECT * FROM hr_leave_requests WHERE leave_id = $1`, [leaveId])).rows[0];
}

/** Cancels a pending or approved request; approved leave returns its days to the ledger. */
export async function cancelLeave(client, { companyId, leaveId, userId, reprocess = null }) {
    const lv = (await client.query(
        `SELECT * FROM hr_leave_requests WHERE company_id = $1 AND leave_id = $2 FOR UPDATE`, [companyId, leaveId])).rows[0];
    if (!lv) throw httpError(404, "Leave request not found");
    if (!["pending", "approved"].includes(lv.status)) throw httpError(409, `Leave request is already ${lv.status}`);

    if (lv.status === "approved") {
        const used = await client.query(
            `SELECT leave_year, -SUM(days) AS days FROM hr_leave_ledger
              WHERE company_id = $1 AND leave_id = $2 AND entry_type = 'used' GROUP BY leave_year`, [companyId, leaveId]);
        for (const u of used.rows) {
            await postLedger(client, {
                companyId, employeeId: lv.employee_id, leaveTypeId: lv.leave_type_id, year: u.leave_year, entryType: "restored",
                days: num(u.days), entryKey: `restored:${leaveId}:${u.leave_year}`, leaveId, remarks: "Leave cancelled", userId,
            });
        }
    }
    await client.query(
        `UPDATE hr_leave_requests SET status = 'cancelled', decided_by = COALESCE($3, decided_by), updated_at = CURRENT_TIMESTAMP
          WHERE company_id = $1 AND leave_id = $2`, [companyId, leaveId, userId]);

    if (lv.status === "approved" && reprocess) {
        const settings = await getSettings(client, companyId);
        const today = todayIn(settings.timezone, boundaryMinutes(settings));
        const start = toYmd(lv.start_date);
        const through = toYmd(lv.end_date) < today ? toYmd(lv.end_date) : addDays(today, -1);
        if (start <= through) await reprocess(client, { companyId, employeeIds: [lv.employee_id], from: start, to: through, force: true });
    }
    return (await client.query(`SELECT * FROM hr_leave_requests WHERE leave_id = $1`, [leaveId])).rows[0];
}

async function notifyEmployee(client, companyId, employeeId, category, title, body, refId) {
    const r = await client.query(`SELECT user_id FROM hr_employees WHERE employee_id = $1`, [employeeId]);
    if (r.rows[0]?.user_id) {
        await notify(client, { companyId, userIds: [r.rows[0].user_id], category, title, body, refType: "leave", refId, dedupeKey: `${category}:${refId}:${title}` });
    }
}

/** Opening balances for a new joiner: accrue whatever is already due. */
export async function initialiseEmployeeLeave(client, companyId, employeeId, today) {
    return runLeaveAccruals(client, companyId, { today, employeeIds: [employeeId] });
}
