// services/hr/hrPayrollEngine.js
//
// Pure payroll maths for ONE employee and ONE month. No database, no env.
// hrPayrollService gathers the inputs, calls computePayrollItem() and stores
// the result, so every rule here is unit-testable.

import { daysInMonth, eachDay, round2 } from "./hrDates.js";

const n = (v, d = 0) => (v == null || v === "" || Number.isNaN(Number(v)) ? d : Number(v));
const clamp01 = (v) => Math.min(1, Math.max(0, v));

export function roundBy(value, mode = "nearest") {
    switch (mode) {
        case "ceil": return Math.ceil(value - 1e-9);
        case "floor": return Math.floor(value + 1e-9);
        case "none": return round2(value);
        default: return Math.round(value);
    }
}

/** Monthly gross that a pay basis represents, used for statutory eligibility. */
export function contractualMonthlyGross(salary, settings) {
    const days = n(settings.costing_days_per_month, 26);
    const hours = n(settings.standard_daily_hours, 8);
    if (salary.pay_basis === "daily") return round2(n(salary.daily_rate) * days);
    if (salary.pay_basis === "hourly") return round2(n(salary.hourly_rate) * hours * days);
    return round2(n(salary.gross_monthly));
}

/** Cost of one regular hour of this employee, including the employer on-cost percentage. */
export function hourlyRate(salary, settings) {
    const days = n(settings.costing_days_per_month, 26);
    const hours = n(settings.standard_daily_hours, 8) || 8;
    let rate;
    if (salary.pay_basis === "daily") rate = n(salary.daily_rate) / hours;
    else if (salary.pay_basis === "hourly") rate = n(salary.hourly_rate);
    else rate = n(salary.gross_monthly) / days / hours;
    return rate;
}

export function costingHourlyRate(salary, settings) {
    return round2Rate(hourlyRate(salary, settings) * (1 + n(settings.labour_cost_burden_percent) / 100));
}

function round2Rate(v) {
    return Math.round(v * 10000) / 10000;
}

/**
 * Expands a salary structure over a monthly gross.
 *   fixed / percent_of_gross / percent_of_basic are computed first,
 *   'balance' takes whatever is left of the gross (never negative).
 * @returns {{code,name,component_id,full_amount,include_in_pf_wage,include_in_esi_wage,is_basic,sort_order}[]}
 */
export function resolveStructure(gross, lines) {
    const sorted = [...lines].sort((a, b) => n(a.sort_order, 100) - n(b.sort_order, 100));
    const amounts = new Map();
    const basicLine = sorted.find((l) => l.is_basic);

    const calcFixedAndPercent = (l) => {
        if (l.calc_type === "fixed") return round2(n(l.value));
        if (l.calc_type === "percent_of_gross") return round2((gross * n(l.value)) / 100);
        return null;
    };
    for (const l of sorted) {
        const v = calcFixedAndPercent(l);
        if (v != null) amounts.set(l.component_id, v);
    }
    if (basicLine && !amounts.has(basicLine.component_id)) amounts.set(basicLine.component_id, 0);
    const basic = basicLine ? amounts.get(basicLine.component_id) ?? 0 : 0;
    for (const l of sorted) {
        if (l.calc_type === "percent_of_basic") amounts.set(l.component_id, round2((basic * n(l.value)) / 100));
    }
    const fixedTotal = [...amounts.values()].reduce((a, b) => a + b, 0);
    for (const l of sorted) {
        if (l.calc_type === "balance") amounts.set(l.component_id, Math.max(0, round2(gross - fixedTotal)));
    }
    return sorted.map((l) => ({ ...l, full_amount: amounts.get(l.component_id) ?? 0 }));
}

function slabAmount(slabs, base) {
    for (const s of slabs ?? []) {
        const from = n(s.from);
        const to = s.to == null ? Infinity : n(s.to);
        if (base >= from && base < to) return n(s.amount);
    }
    return 0;
}

/**
 * Applies the statutory rules.
 * @param {object[]} rules hr_statutory_rules rows
 * @param {{pf_wage,esi_wage,gross_earned,basic_earned}} bases
 * @param {{pf_applicable,esi_applicable,pt_applicable}} flags employee flags
 * @param {number} contractualGross
 */
export function computeStatutory(rules, bases, flags, contractualGross) {
    const lines = [];
    for (const r of [...rules].filter((x) => x.is_active !== false).sort((a, b) => n(a.sort_order, 100) - n(b.sort_order, 100))) {
        if (r.applies_flag && flags[r.applies_flag] === false) continue;
        if (r.eligibility_max_gross != null && contractualGross > n(r.eligibility_max_gross)) continue;
        let base = n(bases[r.base]);
        if (r.base_cap != null) base = Math.min(base, n(r.base_cap));
        let amount = 0;
        if (r.method === "percent") amount = roundBy((base * n(r.rate)) / 100, r.rounding);
        else if (r.method === "fixed") amount = base > 0 ? roundBy(n(r.rate), r.rounding) : 0;
        else if (r.method === "slab") amount = roundBy(slabAmount(r.slabs, n(bases[r.base])), r.rounding);
        if (amount <= 0) continue;
        lines.push({
            line_type: r.party === "employer" ? "employer" : "deduction",
            code: r.code, name: r.name, source: "statutory", amount, is_statutory: true, sort_order: n(r.sort_order, 100),
        });
    }
    return lines;
}

/**
 * Everything one payslip needs.
 *
 * @param {object} i
 * @param {object} i.employee   {pf_applicable, esi_applicable, pt_applicable}
 * @param {object} i.salary     hr_employee_salary row
 * @param {object[]} i.structureLines joined structure lines (monthly basis); empty = a single Basic line
 * @param {object} i.attendance {periodDays, lopDays, presentDays, paidLeaveDays, lateMarks, paidDays, regularHours}
 *        periodDays: days the month is paid over; lopDays: unpaid days inside it (incl. days outside employment);
 *        paidDays: worked + paid-leave days (daily/hourly pay); regularHours: capped worked hours (hourly pay)
 * @param {{hours:number, weightedHours:number}} i.overtime approved, unclaimed OT
 * @param {object[]} i.rules    hr_statutory_rules rows
 * @param {object} i.settings   hr_settings row
 * @param {{adjustment_id,adjustment_type,code,label,amount}[]} i.adjustments pending adjustments for the month
 * @param {{loan_id:number, installment:number, balance:number}[]} i.loans active loans
 */
export function computePayrollItem(i) {
    const { employee, salary, settings, attendance } = i;
    const warnings = [];
    const lines = [];
    const basis = salary.pay_basis ?? "monthly";
    const periodDays = n(attendance.periodDays);
    let lopDays = n(attendance.lopDays);
    const lateMarks = n(attendance.lateMarks);

    let factor = 1;
    let payableDays = 0;
    let lateLop = 0;
    const earningLines = [];

    if (basis === "monthly") {
        const per = n(settings.late_marks_per_half_day);
        if (per > 0) lateLop = Math.floor(lateMarks / per) * 0.5;
        const totalLop = Math.min(periodDays, lopDays + lateLop);
        factor = periodDays > 0 ? clamp01((periodDays - totalLop) / periodDays) : 0;
        payableDays = round2(periodDays - totalLop);
        lopDays = round2(totalLop);

        const gross = n(salary.gross_monthly);
        const structure = i.structureLines?.length
            ? resolveStructure(gross, i.structureLines)
            : [{ code: "BASIC", name: "Basic Salary", component_id: null, full_amount: gross, is_basic: true,
                 include_in_pf_wage: true, include_in_esi_wage: true, sort_order: 10 }];
        for (const s of structure) {
            earningLines.push({
                line_type: "earning", code: s.code, name: s.name, source: "structure",
                full_amount: s.full_amount, amount: round2(s.full_amount * factor),
                pf: !!s.include_in_pf_wage, esi: s.include_in_esi_wage !== false, basic: !!s.is_basic,
                sort_order: n(s.sort_order, 100),
            });
        }
        if (factor < 1) warnings.push(`${lopDays} loss-of-pay day(s) deducted from a ${periodDays}-day month`);
    } else {
        payableDays = round2(n(attendance.paidDays));
        const wages = basis === "daily"
            ? round2(n(salary.daily_rate) * payableDays)
            : round2(n(salary.hourly_rate) * (n(attendance.regularHours) + n(attendance.paidLeaveDays) * n(settings.standard_daily_hours, 8)));
        earningLines.push({
            line_type: "earning", code: "WAGES", name: basis === "daily" ? "Daily wages" : "Hourly wages", source: "wages",
            full_amount: wages, amount: wages, pf: true, esi: true, basic: true, sort_order: 10,
        });
        if (wages === 0) warnings.push("No payable attendance in the period");
    }

    // ---- overtime ----
    const rate = hourlyRate(salary, settings);
    const otHours = round2(n(i.overtime?.hours));
    const otAmount = round2(rate * n(i.overtime?.weightedHours));
    if (otAmount > 0) {
        earningLines.push({
            line_type: "earning", code: "OT", name: `Overtime (${otHours} h)`, source: "overtime",
            full_amount: otAmount, amount: otAmount, pf: false, esi: false, basic: false, sort_order: 900,
        });
    }

    // ---- adjustments (earnings) ----
    for (const a of i.adjustments ?? []) {
        if (a.adjustment_type !== "earning") continue;
        earningLines.push({
            line_type: "earning", code: a.code ?? "ADJ", name: a.label, source: "adjustment", full_amount: n(a.amount),
            amount: round2(a.amount), pf: false, esi: false, basic: false, ref_id: a.adjustment_id, sort_order: 950,
        });
    }

    const sum = (arr, pick = (x) => x.amount) => round2(arr.reduce((t, x) => t + pick(x), 0));
    const gross = sum(earningLines);
    const bases = {
        pf_wage: sum(earningLines.filter((l) => l.pf)),
        esi_wage: sum(earningLines.filter((l) => l.esi)),
        gross_earned: gross,
        basic_earned: sum(earningLines.filter((l) => l.basic)),
    };

    // ---- deductions ----
    const statutory = computeStatutory(
        i.rules ?? [], bases,
        { pf_applicable: employee.pf_applicable, esi_applicable: employee.esi_applicable, pt_applicable: employee.pt_applicable },
        contractualMonthlyGross(salary, settings)
    );
    const deductionLines = statutory.filter((l) => l.line_type === "deduction");
    const employerLines = statutory.filter((l) => l.line_type === "employer");

    if (n(salary.monthly_tds) > 0) {
        deductionLines.push({ line_type: "deduction", code: "TDS", name: "Income tax (TDS)", source: "tds", amount: round2(salary.monthly_tds), sort_order: 800 });
    }
    for (const a of i.adjustments ?? []) {
        if (a.adjustment_type !== "deduction") continue;
        deductionLines.push({
            line_type: "deduction", code: a.code ?? "ADJ", name: a.label, source: "adjustment", amount: round2(a.amount),
            ref_id: a.adjustment_id, sort_order: 950,
        });
    }

    // Loans come last and can never push net pay below zero.
    let available = round2(gross - sum(deductionLines));
    const loanPlan = [];
    for (const l of i.loans ?? []) {
        const take = round2(Math.min(n(l.installment), n(l.balance), Math.max(0, available)));
        if (take <= 0) continue;
        available = round2(available - take);
        loanPlan.push({ loan_id: l.loan_id, amount: take });
        deductionLines.push({ line_type: "deduction", code: "LOAN", name: "Loan / advance recovery", source: "loan", amount: take, ref_id: l.loan_id, sort_order: 970 });
        if (take < n(l.installment) && take < n(l.balance)) warnings.push(`Loan #${l.loan_id}: installment limited to what net pay allows`);
    }

    const totalDeductions = sum(deductionLines);
    let netPay = round2(gross - totalDeductions);
    if (netPay < 0) {
        warnings.push("Deductions exceed earnings; net pay set to 0 - review adjustments and statutory rules");
        netPay = 0;
    }

    const allLines = [...earningLines, ...deductionLines, ...employerLines].map((l, idx) => ({
        line_type: l.line_type, code: l.code, name: l.name, source: l.source,
        full_amount: l.full_amount ?? null, amount: l.amount, is_statutory: !!l.is_statutory,
        ref_id: l.ref_id ?? null, sort_order: l.sort_order ?? idx,
    }));

    return {
        pay_basis: basis,
        period_days: periodDays,
        payable_days: payableDays,
        lop_days: lopDays,
        present_days: round2(n(attendance.presentDays)),
        paid_leave_days: round2(n(attendance.paidLeaveDays)),
        late_marks: lateMarks,
        overtime_hours: otHours,
        gross_earnings: gross,
        total_deductions: totalDeductions,
        employer_contributions: sum(employerLines),
        net_pay: netPay,
        warnings,
        lines: allLines,
        loanPlan,
    };
}

/**
 * Turns a month of attendance rows into the figures computePayrollItem needs.
 *
 * Paid-day rules
 *  - monthly staff: weekly offs and holidays are paid; loss of pay is 1 - paid_fraction on each working day,
 *    plus every day outside the employment window (before joining / after exit).
 *  - a working day with no attendance row is loss of pay (and counted in missingDays) once it is in the past;
 *    a day that has not happened yet is assumed paid so a provisional run is not understated.
 *  - daily / hourly staff are paid only for worked days and paid leave (paidDays / regularHours).
 *
 * @param {object} a
 * @param {string} a.periodStart
 * @param {string} a.periodEnd
 * @param {string} a.joining
 * @param {string|null} a.exit
 * @param {Map<string, object>} a.rows attendance rows keyed by YYYY-MM-DD
 * @param {(ymd:string)=>string} a.dayType
 * @param {string} a.today
 * @param {object} a.settings
 */
export function summarizePeriodAttendance({ periodStart, periodEnd, joining, exit = null, rows, dayType, today, settings }) {
    const all = eachDay(periodStart, periodEnd);
    const basis = settings.payroll_days_basis ?? "calendar";
    const workingCount = all.filter((d) => dayType(d) === "working").length;
    const periodDays = basis === "fixed" ? n(settings.payroll_fixed_days, 30) : basis === "working" ? workingCount : all.length;
    const standardMinutes = n(settings.standard_daily_hours, 8) * 60;

    let lop = 0, present = 0, paidLeave = 0, late = 0, paidDays = 0, regularMinutes = 0, missing = 0, unemployed = 0;
    for (const d of all) {
        const dt = dayType(d);
        const employed = d >= joining && (!exit || d <= exit);
        if (!employed) {
            if (basis !== "working" || dt === "working") { lop += 1; unemployed += 1; }
            continue;
        }
        const row = rows.get(d);
        if (dt === "working") {
            if (!row) {
                if (d < today) { lop += 1; missing += 1; }
                else paidDays += 1; // not yet happened: assume paid
                continue;
            }
            const paid = n(row.paid_fraction);
            lop += 1 - paid;
            present += n(row.present_fraction);
            paidLeave += Math.max(0, paid - n(row.present_fraction));
            paidDays += paid;
            if (row.is_late) late += 1;
            if (n(row.present_fraction) > 0) regularMinutes += Math.min(n(row.worked_minutes), standardMinutes);
        } else if (row && n(row.present_fraction) > 0) {
            // Site work on a weekly off or holiday is payable for daily/hourly workers.
            const paid = n(row.paid_fraction);
            present += n(row.present_fraction);
            paidDays += paid;
            if (n(row.present_fraction) > 0) regularMinutes += Math.min(n(row.worked_minutes), standardMinutes);
        } else if (row && n(row.leave_fraction) > 0) {
            // leave that counts non-working days (e.g. maternity)
            lop += 1 - n(row.paid_fraction);
            paidLeave += n(row.paid_fraction);
        }
    }
    return {
        periodDays,
        lopDays: round2(lop),
        presentDays: round2(present),
        paidLeaveDays: round2(paidLeave),
        lateMarks: late,
        paidDays: round2(paidDays),
        regularHours: round2(regularMinutes / 60),
        missingDays: missing,
        unemployedDays: unemployed,
        calendarDays: all.length,
        daysInPeriodMonth: daysInMonth(Number(periodStart.slice(0, 4)), Number(periodStart.slice(5, 7))),
    };
}
