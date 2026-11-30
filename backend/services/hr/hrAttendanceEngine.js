// services/hr/hrAttendanceEngine.js
//
// Pure manual attendance validation and payroll-related day rules. No database
// or environment access.
//
// Numeric settings arrive from node-pg as strings, so everything is coerced
// with Number() on the way in.

const n = (v, d = 0) => (v == null || v === "" || Number.isNaN(Number(v)) ? d : Number(v));

/** Validates the user-entered values for a manual attendance day. */
export function manualAttendanceValues({ status, workedHours = 0, remarks, settings }) {
    const fractions = { present: 1, half_day: 0.5, absent: 0 };
    if (typeof status !== "string" || !Object.hasOwn(fractions, status)) {
        throw new RangeError("status must be present, half_day or absent");
    }
    if (typeof remarks !== "string") throw new RangeError("remarks are required for a manual attendance entry");
    const note = remarks.trim();
    if (!note) throw new RangeError("remarks are required for a manual attendance entry");
    if (note.length > 255) throw new RangeError("remarks cannot exceed 255 characters");
    if (!["number", "string"].includes(typeof workedHours) ||
        (typeof workedHours === "string" && !workedHours.trim())) {
        throw new RangeError("worked_hours must be between 0 and 24");
    }
    const hours = Number(workedHours);
    if (!Number.isFinite(hours) || hours < 0 || hours > 24) throw new RangeError("worked_hours must be between 0 and 24");
    const workedMinutes = Math.round(hours * 60);
    const halfDayMinutes = n(settings.half_day_min_hours, 4) * 60;
    const fullDayMinutes = n(settings.full_day_min_hours, 7) * 60;
    if (status === "absent" && workedMinutes > 0) throw new RangeError("Absent attendance cannot have worked hours");
    if (workedMinutes > 0 && status === "present" && workedMinutes < fullDayMinutes) {
        throw new RangeError(`present attendance requires at least ${n(settings.full_day_min_hours, 7)} worked hours when hours are supplied`);
    }
    if (workedMinutes > 0 && status === "half_day" && (workedMinutes < halfDayMinutes || workedMinutes >= fullDayMinutes)) {
        throw new RangeError(`half_day attendance must be between ${n(settings.half_day_min_hours, 4)} and ${n(settings.full_day_min_hours, 7)} worked hours`);
    }
    return { status, fraction: fractions[status], workedMinutes, note };
}

/** Overtime minutes for a day: over standard hours (or the whole shift on an off day), thresholded, rounded and capped. */
export function overtimeMinutes(workedMinutes, settings, { offDay = false } = {}) {
    if (!settings.ot_enabled) return 0;
    const standard = n(settings.standard_daily_hours, 8) * 60;
    const over = offDay ? workedMinutes : workedMinutes - standard;
    if (over < n(settings.ot_threshold_minutes, 30)) return 0;
    const step = n(settings.ot_round_minutes, 0);
    const rounded = step > 0 ? Math.floor(over / step) * step : Math.floor(over);
    const cap = n(settings.ot_max_hours_per_day, 4) * 60 + (offDay ? standard : 0);
    return Math.max(0, Math.min(rounded, cap));
}

/** Creates the calendar/leave-based record for a date without a manual entry. */
export function classifyDay({ dayType, leave }) {
    const out = {
        status: "absent", present_fraction: 0, leave_fraction: 0, paid_fraction: 0,
        late_minutes: 0, early_out_minutes: 0, overtime_minutes: 0,
        is_late: false, is_missed_punch: false, worked_minutes: 0, remarks: null,
    };

    if (leave && leave.fraction >= 1) {
        out.status = "on_leave";
        out.leave_fraction = 1;
        out.paid_fraction = leave.isPaid ? 1 : 0;
        return out;
    }

    if (dayType !== "working") {
        out.status = dayType;
        out.paid_fraction = 1;
        return out;
    }

    if (leave) {
        out.leave_fraction = leave.fraction;
        out.paid_fraction = leave.isPaid ? leave.fraction : 0;
        out.status = "on_leave";
        return out;
    }
    return out;
}
