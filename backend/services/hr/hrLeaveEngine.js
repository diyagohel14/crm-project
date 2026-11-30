// services/hr/hrLeaveEngine.js
//
// Pure leave rules: leave-year arithmetic, counting leave days and working out
// which accruals are due. The ledger (hrLeaveService) stores the results; the
// accrual keys returned here make every posting idempotent.

import { addDays, addMonths, daysInMonth, diffDays, eachDay, monthRange, round2 } from "./hrDates.js";

const n = (v, d = 0) => (v == null || v === "" || Number.isNaN(Number(v)) ? d : Number(v));

/** Leave year label of a date: the calendar year in which that leave year STARTS. */
export function leaveYearOf(ymd, startMonth = 1) {
    const y = Number(ymd.slice(0, 4));
    const m = Number(ymd.slice(5, 7));
    return m >= startMonth ? y : y - 1;
}

export function leaveYearRange(year, startMonth = 1) {
    const start = `${year}-${String(startMonth).padStart(2, "0")}-01`;
    const endIdx = addMonths(year, startMonth, 11);
    return { start, end: monthRange(endIdx.year, endIdx.month).end };
}

/**
 * Days a leave request consumes.
 * @param {object} a
 * @param {boolean} a.countWeekoffs weekly offs and holidays inside the range are leave too
 * @param {(ymd:string)=>boolean} a.isOffDay
 * @returns {{days:number, dates:{date:string, fraction:number}[]}}
 */
export function countLeaveDays({ start, end, isHalf = false, countWeekoffs = false, isOffDay }) {
    if (end < start) return { days: 0, dates: [] };
    if (isHalf) {
        const off = !countWeekoffs && isOffDay(start);
        return off ? { days: 0, dates: [] } : { days: 0.5, dates: [{ date: start, fraction: 0.5 }] };
    }
    const dates = eachDay(start, end)
        .filter((d) => countWeekoffs || !isOffDay(d))
        .map((date) => ({ date, fraction: 1 }));
    return { days: dates.length, dates };
}

/** Splits counted leave dates by leave year (a request can straddle a year end). */
export function splitByLeaveYear(dates, startMonth = 1) {
    const out = new Map();
    for (const d of dates) {
        const y = leaveYearOf(d.date, startMonth);
        out.set(y, round2((out.get(y) ?? 0) + d.fraction));
    }
    return out;
}

/** Whole-year entitlement for someone who joins part-way through the leave year, to the nearest half day. */
export function proratedAnnualQuota(quota, joiningDate, yearStart, yearEnd, prorate = true) {
    if (!prorate || joiningDate <= yearStart) return round2(quota);
    if (joiningDate > yearEnd) return 0;
    const jm = Number(joiningDate.slice(5, 7));
    const jy = Number(joiningDate.slice(0, 4));
    const sm = Number(yearStart.slice(5, 7));
    const sy = Number(yearStart.slice(0, 4));
    let monthsLeft = 12 - ((jy - sy) * 12 + (jm - sm));
    if (Number(joiningDate.slice(8, 10)) > 15) monthsLeft -= 1;
    monthsLeft = Math.max(0, Math.min(12, monthsLeft));
    return Math.round(((quota * monthsLeft) / 12) * 2) / 2;
}

/**
 * Accruals that are due as of `today` for one employee and leave type.
 * Returns [{ key, entryType:'accrual', days, remarks }]; the caller skips keys already in the ledger.
 */
export function dueAccruals({ type, joiningDate, exitDate = null, year, startMonth = 1, today }) {
    const quota = n(type.annual_quota);
    if (!type.tracks_balance || quota <= 0 || type.accrual_method === "none" || type.is_comp_off) return [];

    const { start: yStart, end: yEnd } = leaveYearRange(year, startMonth);
    if (joiningDate > yEnd || (exitDate && exitDate < yStart)) return [];
    const eligibleFrom = addDays(joiningDate, n(type.min_service_days));
    if (eligibleFrom > today) return [];

    if (type.accrual_method === "annual") {
        const days = proratedAnnualQuota(quota, joiningDate, yStart, yEnd, type.prorate_first_year);
        return days > 0 ? [{ key: `accrual:${type.leave_type_id}:${year}`, days, remarks: `${year} annual credit` }] : [];
    }

    // monthly
    const perMonth = round2(quota / 12);
    const out = [];
    let cursor = { year: Number(yStart.slice(0, 4)), month: Number(yStart.slice(5, 7)) };
    for (let i = 0; i < 12; i++, cursor = addMonths(cursor.year, cursor.month, 1)) {
        const { start, end } = monthRange(cursor.year, cursor.month);
        if (start > today) break;
        if (end < joiningDate) continue;
        if (exitDate && start > exitDate) break;
        if (type.prorate_first_year && joiningDate > start && Number(joiningDate.slice(8, 10)) > 15) continue;
        out.push({
            key: `accrual:${type.leave_type_id}:${year}:${String(cursor.month).padStart(2, "0")}`,
            days: perMonth,
            remarks: `${cursor.year}-${String(cursor.month).padStart(2, "0")} accrual`,
        });
    }
    return out;
}

/**
 * Year-end carry forward / lapse for one balance.
 * @returns {{carry:number, lapse:number}}
 */
export function yearEndRollover(type, available) {
    const avail = Math.max(0, round2(available));
    if (!type.tracks_balance || avail === 0) return { carry: 0, lapse: 0 };
    if (!type.carry_forward) return { carry: 0, lapse: avail };
    const cap = type.carry_forward_max == null ? avail : Math.min(avail, n(type.carry_forward_max));
    return { carry: round2(cap), lapse: round2(avail - cap) };
}

/** Clamps an accrual so the available balance never exceeds the type's ceiling. */
export function capToMaxBalance(type, currentAvailable, credit) {
    if (type.max_balance == null) return credit;
    return Math.max(0, Math.min(credit, round2(n(type.max_balance) - currentAvailable)));
}

/** Years of service as of a date, e.g. 5.42. */
export function serviceYears(joiningDate, asOf) {
    return round2(diffDays(joiningDate, asOf) / 365.25);
}

export { daysInMonth };
