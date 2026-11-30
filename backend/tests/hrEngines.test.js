// tests/hrEngines.test.js
//
// Unit tests for the pure maths of the HRMS module (no database): dates, attendance
// classification, leave rules and payroll. The golden numbers were checked by hand and
// against an end-to-end run on PostgreSQL.

import test from "node:test";
import assert from "node:assert/strict";

import { addDays, monthRange, toYmd, eachDay } from "../services/hr/hrDates.js";
import {
  classifyDay, manualAttendanceValues, overtimeMinutes,
} from "../services/hr/hrAttendanceEngine.js";
import {
  countLeaveDays, dueAccruals, yearEndRollover, capToMaxBalance, leaveYearOf, proratedAnnualQuota, splitByLeaveYear,
} from "../services/hr/hrLeaveEngine.js";
import {
  resolveStructure, computeStatutory, computePayrollItem, contractualMonthlyGross, roundBy, summarizePeriodAttendance,
} from "../services/hr/hrPayrollEngine.js";
import { DEFAULT_COMPONENTS, DEFAULT_LEAVE_TYPES, DEFAULT_STATUTORY_RULES, DEFAULT_STRUCTURE } from "../services/hr/hrDefaults.js";
import { HR_PERMISSIONS } from "../constants/hrPermissions.js";
import { DEFAULT_PERMISSIONS } from "../constants/defaultPermissions.js";

// ---- shared fixtures -------------------------------------------------------

const SETTINGS = {
  full_day_min_hours: 7, half_day_min_hours: 4, standard_daily_hours: 8,
  late_grace_minutes: 10, missed_punch_policy: "half_day", late_marks_per_half_day: 0,
  ot_enabled: true, ot_threshold_minutes: 30, ot_round_minutes: 15, ot_max_hours_per_day: 4,
  offday_work_policy: "overtime", costing_days_per_month: 26, labour_cost_burden_percent: 0,
  default_shift_start: "09:00", default_shift_end: "18:00",
};

/** The seeded "Standard" structure, shaped like hrPayrollService joins it. */
function structureLines() {
  return DEFAULT_STRUCTURE.lines.map((l, i) => {
    const c = DEFAULT_COMPONENTS.find((x) => x.code === l.code);
    return {
      component_id: i + 1, code: c.code, name: c.name, is_basic: !!c.is_basic, include_in_pf_wage: !!c.include_in_pf_wage,
      include_in_esi_wage: c.include_in_esi_wage !== false, sort_order: c.sort_order, calc_type: l.calc_type, value: l.value,
    };
  });
}

const rules = () => DEFAULT_STATUTORY_RULES.map((r) => ({ is_active: true, rounding: "nearest", slabs: [], ...r }));

const payslip = (gross, lopDays, extra = {}) => computePayrollItem({
  employee: { pf_applicable: true, esi_applicable: true, pt_applicable: true },
  salary: { pay_basis: "monthly", gross_monthly: gross, monthly_tds: 0 },
  structureLines: structureLines(), rules: rules(), settings: SETTINGS,
  attendance: { periodDays: 30, lopDays, presentDays: 30 - lopDays, paidLeaveDays: 0, lateMarks: 0 },
  overtime: { hours: 0, weightedHours: 0 }, adjustments: [], loans: [],
  ...extra,
});

// ---- dates -----------------------------------------------------------------

test("date helpers: month ranges, day arithmetic and DATE normalisation", () => {
  assert.deepEqual(monthRange(2026, 2), { start: "2026-02-01", end: "2026-02-28" });
  assert.deepEqual(monthRange(2028, 2), { start: "2028-02-01", end: "2028-02-29" });
  assert.equal(addDays("2026-12-31", 1), "2027-01-01");
  assert.equal(addDays("2026-03-01", -1), "2026-02-28");
  assert.equal(eachDay("2026-09-28", "2026-10-02").length, 5);
  // pg returns DATE as a local-midnight Date; the result must not depend on the server timezone
  assert.equal(toYmd(new Date(2026, 8, 5)), "2026-09-05");
  assert.equal(toYmd("2026-09-05T00:00:00.000Z"), "2026-09-05");
  assert.equal(toYmd(null), null);
});

// ---- attendance ------------------------------------------------------------

test("calendar attendance fills absences and approved leaves without punch input", () => {
  const absent = classifyDay({ dayType: "working", leave: null });
  assert.equal(absent.status, "absent");
  assert.equal(absent.paid_fraction, 0);

  const paidLeave = classifyDay({ dayType: "working", leave: { fraction: 1, isPaid: true } });
  assert.equal(paidLeave.status, "on_leave");
  assert.equal(paidLeave.paid_fraction, 1);
});

test("manual attendance validates status, remarks and worked-hour consistency", () => {
  const settings = { half_day_min_hours: 4, full_day_min_hours: 7 };
  assert.deepEqual(manualAttendanceValues({ status: "present", workedHours: 8, remarks: "Site shift", settings }), {
    status: "present", fraction: 1, workedMinutes: 480, note: "Site shift",
  });
  assert.deepEqual(manualAttendanceValues({ status: "half_day", workedHours: 5, remarks: "  Half shift  ", settings }), {
    status: "half_day", fraction: 0.5, workedMinutes: 300, note: "Half shift",
  });
  for (const input of [
    { status: "unknown", workedHours: 0, remarks: "reason", settings },
    { status: "present", workedHours: 6, remarks: "reason", settings },
    { status: "half_day", workedHours: 8, remarks: "reason", settings },
    { status: "absent", workedHours: 1, remarks: "reason", settings },
    { status: "present", workedHours: 25, remarks: "reason", settings },
    { status: "present", workedHours: 8, remarks: "  ", settings },
    { status: "present", workedHours: true, remarks: "reason", settings },
    { status: "present", workedHours: [], remarks: "reason", settings },
    { status: "present", workedHours: 8, remarks: {}, settings },
  ]) {
    assert.throws(() => manualAttendanceValues(input), RangeError);
  }
});

test("payroll counts manually worked weekly-off days for daily and hourly wages", () => {
  const attendance = summarizePeriodAttendance({
    periodStart: "2026-09-01", periodEnd: "2026-09-02", joining: "2026-01-01", today: "2026-09-03",
    rows: new Map([
      ["2026-09-01", { present_fraction: 1, paid_fraction: 1, worked_minutes: 480 }],
      ["2026-09-02", { present_fraction: 1, paid_fraction: 1, worked_minutes: 360 }],
    ]),
    dayType: (date) => date === "2026-09-02" ? "weekly_off" : "working",
    settings: { payroll_days_basis: "working", standard_daily_hours: 8 },
  });
  assert.equal(attendance.presentDays, 2);
  assert.equal(attendance.paidDays, 2);
  assert.equal(attendance.regularHours, 14);
});

test("calendar attendance marks off days as paid and manual off-day hours qualify for overtime", () => {
  const unpaid = classifyDay({ dayType: "working", leave: { fraction: 1, isPaid: false } });
  assert.equal(unpaid.paid_fraction, 0);

  const sunday = classifyDay({ dayType: "weekly_off", leave: null });
  assert.equal(sunday.status, "weekly_off");
  assert.equal(sunday.paid_fraction, 1);
  assert.equal(overtimeMinutes(240, SETTINGS, { offDay: true }), 240);
});

test("overtime: threshold, rounding down to the step, daily cap and the master switch", () => {
  assert.equal(overtimeMinutes(480 + 20, SETTINGS), 0, "below the 30 minute threshold");
  assert.equal(overtimeMinutes(480 + 50, SETTINGS), 45, "rounded down to a 15 minute step");
  assert.equal(overtimeMinutes(480 + 600, SETTINGS), 240, "capped at 4 hours");
  assert.equal(overtimeMinutes(480 + 120, { ...SETTINGS, ot_enabled: false }), 0);
});

// ---- leave -----------------------------------------------------------------

test("leave days skip weekly offs unless the type counts them", () => {
  const isOff = (d) => new Date(`${d}T00:00:00Z`).getUTCDay() === 0;       // Sundays off
  // Fri 2026-09-04 .. Mon 2026-09-07 covers a Sunday
  assert.equal(countLeaveDays({ start: "2026-09-04", end: "2026-09-07", isOffDay: isOff }).days, 3);
  assert.equal(countLeaveDays({ start: "2026-09-04", end: "2026-09-07", countWeekoffs: true, isOffDay: isOff }).days, 4);
  assert.equal(countLeaveDays({ start: "2026-09-02", end: "2026-09-02", isHalf: true, isOffDay: isOff }).days, 0.5);
  assert.equal(countLeaveDays({ start: "2026-09-06", end: "2026-09-06", isHalf: true, isOffDay: isOff }).days, 0, "half day on an off day");
  assert.equal(countLeaveDays({ start: "2026-09-07", end: "2026-09-04", isOffDay: isOff }).days, 0);
});

test("leave years and requests that straddle a year end", () => {
  assert.equal(leaveYearOf("2026-03-31", 4), 2025);
  assert.equal(leaveYearOf("2026-04-01", 4), 2026);
  const split = splitByLeaveYear([{ date: "2026-12-31", fraction: 1 }, { date: "2027-01-01", fraction: 1 }, { date: "2027-01-02", fraction: 0.5 }]);
  assert.equal(split.get(2026), 1);
  assert.equal(split.get(2027), 1.5);
});

test("monthly accrual credits one twelfth per month and respects the minimum service period", () => {
  const cl = { ...DEFAULT_LEAVE_TYPES.find((t) => t.code === "CL"), leave_type_id: 1, tracks_balance: true };
  const credits = dueAccruals({ type: cl, joiningDate: "2025-01-01", year: 2026, today: "2026-03-20" });
  assert.equal(credits.length, 3, "Jan, Feb, Mar");
  assert.ok(credits.every((c) => c.days === 1));
  assert.equal(new Set(credits.map((c) => c.key)).size, 3, "keys are unique so a re-run cannot double credit");

  const el = { ...DEFAULT_LEAVE_TYPES.find((t) => t.code === "EL"), leave_type_id: 3, tracks_balance: true };
  assert.equal(dueAccruals({ type: el, joiningDate: "2026-08-01", year: 2026, today: "2026-09-15" }).length, 0, "EL needs 90 days of service");

  const sl = { ...DEFAULT_LEAVE_TYPES.find((t) => t.code === "SL"), leave_type_id: 2, tracks_balance: true };
  const annual = dueAccruals({ type: sl, joiningDate: "2025-01-01", year: 2026, today: "2026-02-01" });
  assert.equal(annual.length, 1);
  assert.equal(annual[0].days, 7);

  const lop = { ...DEFAULT_LEAVE_TYPES.find((t) => t.code === "LOP"), leave_type_id: 6 };
  assert.deepEqual(dueAccruals({ type: lop, joiningDate: "2025-01-01", year: 2026, today: "2026-12-01" }), []);
});

test("year end: carry forward is capped, the rest lapses; balance ceilings hold", () => {
  const el = DEFAULT_LEAVE_TYPES.find((t) => t.code === "EL");
  assert.deepEqual(yearEndRollover({ ...el, tracks_balance: true }, 40), { carry: 30, lapse: 10 });
  assert.deepEqual(yearEndRollover({ ...el, tracks_balance: true }, 12), { carry: 12, lapse: 0 });
  assert.deepEqual(yearEndRollover({ tracks_balance: true, carry_forward: false }, 5), { carry: 0, lapse: 5 });
  assert.equal(capToMaxBalance({ max_balance: 45 }, 44, 1.25), 1);
  assert.equal(capToMaxBalance({ max_balance: 45 }, 45, 1), 0);
  assert.equal(capToMaxBalance({ max_balance: null }, 100, 1), 1);
  assert.equal(proratedAnnualQuota(12, "2026-01-01", "2026-01-01", "2026-12-31"), 12);
});

// ---- payroll ---------------------------------------------------------------

test("salary structure: percentages of gross and basic, fixed amounts, balance takes the rest", () => {
  const out = Object.fromEntries(resolveStructure(30000, structureLines()).map((l) => [l.code, l.full_amount]));
  assert.deepEqual(out, { BASIC: 15000, HRA: 6000, CONV: 1600, SPL: 7400 });
  assert.equal(Object.values(out).reduce((a, b) => a + b, 0), 30000);
  // a low gross must never produce a negative balance line
  assert.equal(resolveStructure(1000, structureLines()).find((l) => l.code === "SPL").full_amount, 0);
});

test("statutory rules: PF wage ceiling, ESI eligibility, professional tax slab, applicability flags", () => {
  const flags = { pf_applicable: true, esi_applicable: true, pt_applicable: true };
  const lines = (bases, f = flags, gross = bases.gross_earned) => Object.fromEntries(computeStatutory(rules(), bases, f, gross).map((l) => [l.code, l.amount]));

  // Gross 43,500: PF capped at the 15,000 wage ceiling, no ESI above 21,000, PT slab 200
  assert.deepEqual(lines({ pf_wage: 21750, esi_wage: 43500, gross_earned: 43500, basic_earned: 21750 }), { PF_EE: 1800, PF_ER: 1800, PT: 200 });
  // Gross 18,000: ESI applies (0.75% employee, 3.25% employer), PT nil below 12,000..>=12,000 is 200
  const low = lines({ pf_wage: 9000, esi_wage: 18000, gross_earned: 18000, basic_earned: 9000 });
  assert.equal(low.ESI_EE, 135);
  assert.equal(low.ESI_ER, 585);
  assert.equal(low.PF_EE, 1080);
  assert.equal(lines({ pf_wage: 5000, esi_wage: 10000, gross_earned: 10000, basic_earned: 5000 }).PT, undefined, "PT slab is nil under 12,000");
  // employee flagged exempt from PF
  assert.equal(lines({ pf_wage: 21750, esi_wage: 43500, gross_earned: 43500, basic_earned: 21750 }, { ...flags, pf_applicable: false }).PF_EE, undefined);
});

test("payslip golden: full month, half-day loss of pay, one day loss of pay", () => {
  const full = payslip(30000, 0);
  assert.equal(full.gross_earnings, 30000);
  assert.equal(full.total_deductions, 1800 + 200);        // PF 12% of the 15,000 ceiling + PT
  assert.equal(full.net_pay, 28000);
  assert.equal(full.employer_contributions, 1800);

  const half = payslip(30000, 0.5);                       // Ravi in the end-to-end run
  assert.equal(half.gross_earnings, 29500);
  assert.equal(half.net_pay, 27530);
  assert.equal(half.lop_days, 0.5);
  assert.equal(half.warnings.length, 1);

  const one = payslip(45000, 1);                          // Meena in the end-to-end run
  assert.equal(one.gross_earnings, 43500);
  assert.equal(one.net_pay, 41500);
});

test("payslip: overtime, adjustments, TDS and loan recovery; net pay never negative", () => {
  const rate = 30000 / 26 / 8;
  const withOt = payslip(30000, 0, { overtime: { hours: 4, weightedHours: 4 } });
  assert.equal(withOt.gross_earnings, Math.round((30000 + rate * 4) * 100) / 100);
  assert.ok(withOt.lines.some((l) => l.code === "OT"));

  const adj = payslip(30000, 0, {
    adjustments: [
      { adjustment_id: 1, adjustment_type: "earning", code: "BONUS", label: "Diwali bonus", amount: 2000 },
      { adjustment_id: 2, adjustment_type: "deduction", code: "FINE", label: "Damaged PPE", amount: 500 },
    ],
    salary: { pay_basis: "monthly", gross_monthly: 30000, monthly_tds: 300 },
  });
  assert.equal(adj.gross_earnings, 32000);
  assert.equal(adj.net_pay, 32000 - 1800 - 200 - 300 - 500);

  const loan = payslip(30000, 0, { loans: [{ loan_id: 9, installment: 5000, balance: 3000 }] });
  assert.equal(loan.loanPlan[0].amount, 3000, "recovery limited to the outstanding balance");
  assert.equal(loan.net_pay, 28000 - 3000);

  const crushed = payslip(30000, 0, { loans: [{ loan_id: 9, installment: 99999, balance: 99999 }] });
  assert.equal(crushed.net_pay, 0);
  assert.ok(crushed.net_pay >= 0);
});

test("payslip: daily and hourly wage staff are paid for worked days and hours only", () => {
  const daily = computePayrollItem({
    employee: { pf_applicable: false, esi_applicable: false, pt_applicable: false },
    salary: { pay_basis: "daily", daily_rate: 800 }, rules: rules(), settings: SETTINGS, structureLines: [],
    attendance: { periodDays: 30, lopDays: 0, presentDays: 20, paidLeaveDays: 1, lateMarks: 0, paidDays: 21 },
    overtime: { hours: 0, weightedHours: 0 }, adjustments: [], loans: [],
  });
  assert.equal(daily.gross_earnings, 16800);
  assert.equal(daily.net_pay, 16800);

  const hourly = computePayrollItem({
    employee: { pf_applicable: false, esi_applicable: false, pt_applicable: false },
    salary: { pay_basis: "hourly", hourly_rate: 100 }, rules: rules(), settings: SETTINGS, structureLines: [],
    attendance: { periodDays: 30, lopDays: 0, presentDays: 10, paidLeaveDays: 1, lateMarks: 0, regularHours: 80 },
    overtime: { hours: 0, weightedHours: 0 }, adjustments: [], loans: [],
  });
  assert.equal(hourly.gross_earnings, 100 * (80 + 8));
});

test("pay basis maths and rounding helpers", () => {
  assert.equal(contractualMonthlyGross({ pay_basis: "daily", daily_rate: 800 }, SETTINGS), 800 * 26);
  assert.equal(contractualMonthlyGross({ pay_basis: "hourly", hourly_rate: 100 }, SETTINGS), 100 * 8 * 26);
  assert.equal(roundBy(135.01, "ceil"), 136);
  assert.equal(roundBy(135.99, "floor"), 135);
  assert.equal(roundBy(135.5, "nearest"), 136);
  assert.equal(roundBy(135.456, "none"), 135.46);
});

// ---- permissions -----------------------------------------------------------

test("HRMS permissions: unique, shipped with every new company, legacy names gone", () => {
  const names = HR_PERMISSIONS.map((p) => p.permissionName);
  assert.equal(new Set(names).size, names.length, "no duplicate permission names");
  assert.ok(names.every((n) => n.startsWith("hr_")));
  assert.ok(HR_PERMISSIONS.every((p) => p.moduleName === "HRMS"));
  const shipped = new Set(DEFAULT_PERMISSIONS.map((p) => p.permissionName));
  for (const n of names) assert.ok(shipped.has(n), `${n} is part of the default company permissions`);
  assert.ok(![...shipped].some((n) => n.startsWith("hrms_")), "no legacy hrms_* permission remains");
  const all = DEFAULT_PERMISSIONS.map((p) => p.permissionName);
  assert.equal(new Set(all).size, all.length, "default permission names are unique");
});
