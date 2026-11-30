// services/hr/hrExitEngine.js
//
// Pure full-and-final settlement rules. Salary for the last (part) month is
// NOT computed here - it flows through the normal payroll run, which already
// pro-rates by the employment window. This only produces the extra items:
// leave encashment, gratuity and notice-shortfall recovery.

import { diffDays, round2 } from "./hrDates.js";
import { serviceYears } from "./hrLeaveEngine.js";

const n = (v, d = 0) => (v == null || v === "" || Number.isNaN(Number(v)) ? d : Number(v));

/** Completed years, with a part-year of six months or more rounded up (Payment of Gratuity Act convention). */
export function gratuityYears(joiningDate, lastWorkingDate) {
    const days = diffDays(joiningDate, lastWorkingDate) + 1;
    const full = Math.floor(days / 365.25);
    const remMonths = (days - full * 365.25) / 30.4375;
    return remMonths >= 6 ? full + 1 : full;
}

/**
 * @param {object} i
 * @param {string} i.exitType
 * @param {string} i.joiningDate
 * @param {string} i.requestDate
 * @param {string} i.lastWorkingDate
 * @param {number} i.noticeDays notice the employee owed
 * @param {number} i.monthlyWageForGratuity last drawn monthly basic (or wage)
 * @param {number} i.dailyRate pay for one day (gross / costing days)
 * @param {{code:string, available:number, encashable:boolean}[]} i.leaveBalances
 * @param {number} i.loanOutstanding
 * @param {object} i.settings hr_settings row
 */
export function computeSettlement(i) {
    const { settings } = i;
    const lines = [];
    const notes = [];

    const encashDays = round2(i.leaveBalances.filter((b) => b.encashable).reduce((t, b) => t + Math.max(0, n(b.available)), 0));
    const encashment = round2(encashDays * n(i.dailyRate));
    if (encashment > 0) lines.push({ code: "LEAVE_ENCASH", label: `Leave encashment (${encashDays} days)`, type: "earning", amount: encashment });

    let gratuity = 0;
    const years = serviceYears(i.joiningDate, i.lastWorkingDate);
    if (settings.gratuity_enabled) {
        if (years >= n(settings.gratuity_min_years, 5)) {
            const completed = gratuityYears(i.joiningDate, i.lastWorkingDate);
            gratuity = Math.min(round2((n(i.monthlyWageForGratuity) * 15 / 26) * completed), n(settings.gratuity_cap, Infinity));
            if (gratuity > 0) lines.push({ code: "GRATUITY", label: `Gratuity (${completed} years)`, type: "earning", amount: gratuity });
        } else {
            notes.push(`Gratuity not due: ${years} years of service (minimum ${settings.gratuity_min_years})`);
        }
    }

    let shortfallDays = 0;
    let shortfallRecovery = 0;
    if (i.exitType === "resignation" && settings.recover_notice_shortfall) {
        const served = Math.max(0, diffDays(i.requestDate, i.lastWorkingDate));
        shortfallDays = Math.max(0, n(i.noticeDays) - served);
        shortfallRecovery = round2(shortfallDays * n(i.dailyRate));
        if (shortfallRecovery > 0) lines.push({ code: "NOTICE_RECOVERY", label: `Notice shortfall recovery (${shortfallDays} days)`, type: "deduction", amount: shortfallRecovery });
    }

    if (n(i.loanOutstanding) > 0) notes.push(`Outstanding loan/advance of ${round2(i.loanOutstanding)} is recovered from the final salary, up to the net pay available`);

    const earnings = round2(lines.filter((l) => l.type === "earning").reduce((t, l) => t + l.amount, 0));
    const deductions = round2(lines.filter((l) => l.type === "deduction").reduce((t, l) => t + l.amount, 0));
    return {
        lines, notes, years, encashDays, encashment, gratuity, shortfallDays, shortfallRecovery,
        loanOutstanding: round2(n(i.loanOutstanding)), total_earnings: earnings, total_deductions: deductions, net: round2(earnings - deductions),
    };
}
