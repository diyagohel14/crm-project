// services/hr/hrDates.js
//
// Date helpers for the HRMS engine. Calendar dates travel as "YYYY-MM-DD"
// strings and are never turned into local Dates (no timezone drift); instants
// (punches) are converted to the company's timezone only when a calendar date
// or a minute-of-day is needed. Pure: no database, no env.

const MS_PER_DAY = 86400000;

export function isYmd(v) {
    if (typeof v !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(v)) return false;
    const d = new Date(`${v}T00:00:00Z`);
    return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === v;
}

export function parseYmd(v) {
    if (!isYmd(v)) throw new Error(`Invalid date '${v}', expected YYYY-MM-DD`);
    return new Date(`${v}T00:00:00Z`);
}

export function formatYmd(date) {
    return date.toISOString().slice(0, 10);
}

/** node-pg returns DATE columns as JS Dates at local midnight; normalise to YYYY-MM-DD. */
export function toYmd(v) {
    if (v == null) return null;
    if (typeof v === "string") return v.slice(0, 10);
    const y = v.getFullYear();
    const m = String(v.getMonth() + 1).padStart(2, "0");
    const d = String(v.getDate()).padStart(2, "0");
    return `${y}-${m}-${d}`;
}

export function addDays(ymd, n) {
    return formatYmd(new Date(parseYmd(ymd).getTime() + n * MS_PER_DAY));
}

/** Whole days from a to b (b - a). */
export function diffDays(a, b) {
    return Math.round((parseYmd(b).getTime() - parseYmd(a).getTime()) / MS_PER_DAY);
}

/** Inclusive list of dates start..end. */
export function eachDay(start, end) {
    const out = [];
    if (start > end) return out;
    for (let d = start; d <= end; d = addDays(d, 1)) out.push(d);
    return out;
}

/** 0 = Sunday .. 6 = Saturday. */
export function dayOfWeek(ymd) {
    return parseYmd(ymd).getUTCDay();
}

/** 1st..5th occurrence of this weekday inside its month. */
export function weekdayOccurrence(ymd) {
    return Math.ceil(Number(ymd.slice(8, 10)) / 7);
}

export function daysInMonth(year, month) {
    return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

export function monthRange(year, month) {
    const mm = String(month).padStart(2, "0");
    return { start: `${year}-${mm}-01`, end: `${year}-${mm}-${String(daysInMonth(year, month)).padStart(2, "0")}` };
}

export function addMonths(year, month, n) {
    const idx = year * 12 + (month - 1) + n;
    return { year: Math.floor(idx / 12), month: (idx % 12) + 1 };
}

/** "09:30" / "09:30:00" -> minutes since midnight. */
export function timeToMinutes(t) {
    if (t == null) return null;
    const [h, m] = String(t).split(":");
    return Number(h) * 60 + Number(m);
}

const formatterCache = new Map();
function partsFormatter(tz) {
    let f = formatterCache.get(tz);
    if (!f) {
        f = new Intl.DateTimeFormat("en-GB", {
            timeZone: tz, hourCycle: "h23",
            year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit",
        });
        formatterCache.set(tz, f);
    }
    return f;
}

/** Local calendar date and minute-of-day of an instant in `tz`. */
export function localParts(instant, tz) {
    const d = instant instanceof Date ? instant : new Date(instant);
    const parts = Object.fromEntries(partsFormatter(tz).formatToParts(d).map((p) => [p.type, p.value]));
    return {
        date: `${parts.year}-${parts.month}-${parts.day}`,
        minutes: Number(parts.hour) * 60 + Number(parts.minute),
    };
}

/**
 * The attendance date an instant belongs to: the local date after moving the
 * day boundary (a 05:00 boundary files a 02:00 punch under the previous date).
 */
export function attendanceDateOf(instant, tz, boundaryMinutes = 0) {
    const d = instant instanceof Date ? instant : new Date(instant);
    return localParts(new Date(d.getTime() - boundaryMinutes * 60000), tz).date;
}

/** Today's attendance date in the company's timezone. */
export function todayIn(tz, boundaryMinutes = 0, now = new Date()) {
    return attendanceDateOf(now, tz, boundaryMinutes);
}

/**
 * Minute-of-day of an instant relative to its attendance date, so a 01:30 punch
 * under a 05:00 boundary reads as 25:30 of the previous day (1530 minutes).
 */
export function minutesIntoAttendanceDay(instant, tz, boundaryMinutes = 0) {
    const d = instant instanceof Date ? instant : new Date(instant);
    const shifted = localParts(new Date(d.getTime() - boundaryMinutes * 60000), tz);
    return shifted.minutes + boundaryMinutes;
}

/** UTC instant range [from, to) that covers attendance dates from..to in `tz` (all fixed-offset zones). */
export function instantRangeForDates(from, to, tz, boundaryMinutes = 0) {
    // Probe the zone offset at noon UTC on the first day; Asia/Kolkata and most
    // business zones have a fixed offset. DST zones are off by at most an hour
    // at the window edge, which only widens the fetch - classification is by
    // attendanceDateOf(), never by this window.
    const probe = new Date(`${from}T12:00:00Z`);
    const local = localParts(probe, tz);
    const offsetMin = (Number(local.date.slice(8, 10)) - Number(from.slice(8, 10))) * 1440
        + (local.minutes - 720);
    const start = new Date(`${from}T00:00:00Z`).getTime() - offsetMin * 60000 + boundaryMinutes * 60000;
    const end = new Date(`${addDays(to, 1)}T00:00:00Z`).getTime() - offsetMin * 60000 + boundaryMinutes * 60000;
    return { start: new Date(start - 2 * 3600000), end: new Date(end + 2 * 3600000) };
}

export function isValidTimezone(tz) {
    try {
        new Intl.DateTimeFormat("en-GB", { timeZone: tz });
        return true;
    } catch {
        return false;
    }
}

export function round2(n) {
    return Math.round((Number(n) + Number.EPSILON) * 100) / 100;
}
