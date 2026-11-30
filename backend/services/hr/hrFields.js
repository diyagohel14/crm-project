// services/hr/hrFields.js
//
// Declarative request-body validation for the HR configuration tables.
//
//   const spec = { name: { type: "text", required: true, max: 100 }, rate: { type: "num", min: 0, max: 100 } };
//   const values = readFields(body, spec, { partial: false });   // only the columns present, validated
//
// Unknown keys are ignored (never reach SQL), so a spec is also the column whitelist.

import { httpError } from "../crmService.js";
import { isValidTimezone } from "./hrDates.js";

const isBlank = (v) => v === undefined || v === null || (typeof v === "string" && v.trim() === "");

export function readFields(body, spec, { partial = false } = {}) {
    const out = {};
    for (const [col, rule] of Object.entries(spec)) {
        const present = Object.prototype.hasOwnProperty.call(body ?? {}, col);
        if (!present) {
            if (!partial && rule.required) throw httpError(400, `${col} is required`);
            continue;
        }
        const raw = body[col];
        if (isBlank(raw)) {
            if (rule.required) throw httpError(400, `${col} is required`);
            if (rule.nullable !== false) out[col] = null;
            continue;
        }
        out[col] = convert(col, raw, rule);
    }
    return out;
}

function convert(col, raw, rule) {
    switch (rule.type) {
        case "text": {
            const s = String(raw).trim();
            if (rule.max && s.length > rule.max) throw httpError(400, `${col} can be at most ${rule.max} characters`);
            return s;
        }
        case "enum": {
            const s = String(raw).trim();
            if (!rule.values.includes(s)) throw httpError(400, `${col} must be one of ${rule.values.join(", ")}`);
            return s;
        }
        case "int":
        case "num": {
            const n = Number(raw);
            if (!Number.isFinite(n) || (rule.type === "int" && !Number.isInteger(n))) throw httpError(400, `${col} must be a ${rule.type === "int" ? "whole " : ""}number`);
            if (rule.min != null && n < rule.min) throw httpError(400, `${col} must be at least ${rule.min}`);
            if (rule.max != null && n > rule.max) throw httpError(400, `${col} must be at most ${rule.max}`);
            return n;
        }
        case "bool": {
            if (typeof raw === "boolean") return raw;
            if (raw === "true" || raw === 1 || raw === "1") return true;
            if (raw === "false" || raw === 0 || raw === "0") return false;
            throw httpError(400, `${col} must be true or false`);
        }
        case "date": {
            if (typeof raw !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(raw) || Number.isNaN(Date.parse(`${raw}T00:00:00Z`))) throw httpError(400, `${col} must be a date as YYYY-MM-DD`);
            return raw;
        }
        case "time": {
            if (typeof raw !== "string" || !/^([01]\d|2[0-3]):[0-5]\d(:[0-5]\d)?$/.test(raw)) throw httpError(400, `${col} must be a time as HH:MM`);
            return raw.slice(0, 5);
        }
        case "tz": {
            if (!isValidTimezone(String(raw))) throw httpError(400, `${col} is not a valid time zone`);
            return String(raw);
        }
        case "intArray": {
            if (!Array.isArray(raw)) throw httpError(400, `${col} must be a list of whole numbers`);
            const arr = raw.map(Number);
            if (arr.some((n) => !Number.isInteger(n) || (rule.min != null && n < rule.min) || (rule.max != null && n > rule.max))) {
                throw httpError(400, `${col} must be a list of whole numbers${rule.min != null ? ` from ${rule.min} to ${rule.max}` : ""}`);
            }
            return [...new Set(arr)].sort((a, b) => a - b);
        }
        case "json": {
            if (rule.check) rule.check(raw);
            return JSON.stringify(raw);
        }
        default:
            throw new Error(`Unknown field type ${rule.type}`);
    }
}

/** INSERT ... RETURNING * from validated values plus fixed extras. */
export async function insertRow(db, table, values, extras = {}) {
    const all = { ...values, ...extras };
    const keys = Object.keys(all);
    const casts = (k) => (spec_json.has(k) ? "::jsonb" : "");
    const r = await db.query(
        `INSERT INTO ${table} (${keys.join(", ")}) VALUES (${keys.map((k, i) => `$${i + 1}${casts(k)}`).join(", ")}) RETURNING *`,
        keys.map((k) => all[k]));
    return r.rows[0];
}

/** UPDATE ... WHERE <key cols> RETURNING *; null when nothing matched. */
export async function updateRow(db, table, values, where, { touch = true } = {}) {
    const keys = Object.keys(values);
    if (!keys.length) throw httpError(400, "Nothing to update");
    const wk = Object.keys(where);
    const r = await db.query(
        `UPDATE ${table} SET ${keys.map((k, i) => `${k} = $${i + 1}${spec_json.has(k) ? "::jsonb" : ""}`).join(", ")}${touch ? ", updated_at = CURRENT_TIMESTAMP" : ""}
          WHERE ${wk.map((k, i) => `${k} = $${keys.length + i + 1}`).join(" AND ")} RETURNING *`,
        [...keys.map((k) => values[k]), ...wk.map((k) => where[k])]);
    return r.rows[0] ?? null;
}

// columns that hold JSONB (insert/update add the cast)
const spec_json = new Set(["slabs"]);

// ---------------------------------------------------------------------------
// Specs (also the column whitelists)
// ---------------------------------------------------------------------------

const HH = { type: "time" };
export const SETTINGS_SPEC = {
    timezone: { type: "tz" },
    weekly_off_days: { type: "intArray", min: 0, max: 6 },
    alternate_saturday_off_weeks: { type: "intArray", min: 1, max: 5 },
    day_boundary_time: HH,
    standard_daily_hours: { type: "num", min: 1, max: 24 },
    full_day_min_hours: { type: "num", min: 0, max: 24 },
    half_day_min_hours: { type: "num", min: 0, max: 24 },
    unpaid_break_minutes: { type: "int", min: 0, max: 240 },
    default_shift_start: HH,
    default_shift_end: HH,
    late_grace_minutes: { type: "int", min: 0, max: 240 },
    late_marks_per_half_day: { type: "int", min: 0, max: 31 },
    missed_punch_policy: { type: "enum", values: ["present", "half_day", "absent"] },
    min_punch_gap_minutes: { type: "int", min: 0, max: 120 },
    geofence_enforcement: { type: "enum", values: ["off", "flag", "block"] },
    ot_enabled: { type: "bool" },
    ot_threshold_minutes: { type: "int", min: 0, max: 600 },
    ot_round_minutes: { type: "int", min: 1, max: 120 },
    ot_multiplier: { type: "num", min: 1, max: 5 },
    ot_max_hours_per_day: { type: "num", min: 0, max: 24 },
    ot_auto_approve: { type: "bool" },
    offday_work_policy: { type: "enum", values: ["overtime", "comp_off", "none"] },
    leave_year_start_month: { type: "int", min: 1, max: 12 },
    leave_auto_approve_max_days: { type: "num", min: 0, max: 30 },
    leave_backdate_days: { type: "int", min: 0, max: 365 },
    approval_escalation_hours: { type: "int", min: 0, max: 720 },
    probation_months: { type: "int", min: 0, max: 24 },
    default_notice_days: { type: "int", min: 0, max: 365 },
    gratuity_enabled: { type: "bool" },
    gratuity_min_years: { type: "num", min: 0, max: 50 },
    gratuity_cap: { type: "num", min: 0 },
    recover_notice_shortfall: { type: "bool" },
    document_expiry_alert_days: { type: "intArray", min: 1, max: 365 },
    payroll_auto_generate: { type: "bool" },
    payroll_generate_day: { type: "int", min: 1, max: 28 },
    payroll_days_basis: { type: "enum", values: ["calendar", "working", "fixed"] },
    payroll_fixed_days: { type: "int", min: 1, max: 31 },
    payroll_enforce_maker_checker: { type: "bool" },
    costing_days_per_month: { type: "num", min: 1, max: 31 },
    labour_cost_burden_percent: { type: "num", min: 0, max: 200 },
    timesheet_auto_post: { type: "bool" },
    timesheet_auto_approve: { type: "bool" },
    automation_enabled: { type: "bool" },
    daily_job_time: HH,
    attendance_recompute_days: { type: "int", min: 1, max: 31 },
};

export const LOCATION_SPEC = {
    location_name: { type: "text", required: true, max: 150 },
    location_type: { type: "enum", values: ["office", "site", "warehouse", "other"] },
    branch_id: { type: "int", min: 1 },
    project_id: { type: "int", min: 1 },
    site_id: { type: "int", min: 1 },
    address: { type: "text", max: 255 },
    latitude: { type: "num", min: -90, max: 90 },
    longitude: { type: "num", min: -180, max: 180 },
    radius_meters: { type: "int", min: 1, max: 50000 },
    is_active: { type: "bool", nullable: false },
};

export const COMPONENT_SPEC = {
    code: { type: "text", required: true, max: 30 },
    name: { type: "text", required: true, max: 100 },
    component_type: { type: "enum", values: ["earning", "deduction"], required: true },
    is_basic: { type: "bool", nullable: false },
    include_in_pf_wage: { type: "bool", nullable: false },
    include_in_esi_wage: { type: "bool", nullable: false },
    is_taxable: { type: "bool", nullable: false },
    sort_order: { type: "int", min: 0, max: 10000 },
    is_active: { type: "bool", nullable: false },
};

export const LEAVE_TYPE_SPEC = {
    code: { type: "text", required: true, max: 20 },
    name: { type: "text", required: true, max: 100 },
    is_paid: { type: "bool", nullable: false },
    tracks_balance: { type: "bool", nullable: false },
    annual_quota: { type: "num", min: 0, max: 366 },
    accrual_method: { type: "enum", values: ["none", "annual", "monthly"] },
    prorate_first_year: { type: "bool", nullable: false },
    min_service_days: { type: "int", min: 0, max: 3650 },
    carry_forward: { type: "bool", nullable: false },
    carry_forward_max: { type: "num", min: 0, max: 366 },
    max_balance: { type: "num", min: 0, max: 1000 },
    encashable: { type: "bool", nullable: false },
    half_day_allowed: { type: "bool", nullable: false },
    max_consecutive_days: { type: "num", min: 0.5, max: 366 },
    doc_required_after_days: { type: "num", min: 0, max: 366 },
    count_weekoffs: { type: "bool", nullable: false },
    allow_negative: { type: "bool", nullable: false },
    gender_restriction: { type: "enum", values: ["male", "female"] },
    is_comp_off: { type: "bool", nullable: false },
    sort_order: { type: "int", min: 0, max: 10000 },
    is_active: { type: "bool", nullable: false },
};

function checkSlabs(slabs) {
    if (!Array.isArray(slabs)) throw httpError(400, "slabs must be a list of {from, to, amount}");
    let last = -Infinity;
    for (const s of slabs) {
        if (!Number.isFinite(Number(s.from)) || !Number.isFinite(Number(s.amount)) || Number(s.amount) < 0 || (s.to != null && !(Number(s.to) > Number(s.from)))) {
            throw httpError(400, "Each slab needs from, amount >= 0 and (optionally) to > from");
        }
        if (Number(s.from) < last) throw httpError(400, "slabs must be in ascending order without overlap");
        last = s.to == null ? Infinity : Number(s.to);
    }
}
export const RULE_SPEC = {
    code: { type: "text", required: true, max: 30 },
    name: { type: "text", required: true, max: 100 },
    party: { type: "enum", values: ["employee", "employer"], required: true },
    base: { type: "enum", values: ["pf_wage", "esi_wage", "gross_earned", "basic_earned"], required: true },
    method: { type: "enum", values: ["percent", "fixed", "slab"], required: true },
    rate: { type: "num", min: 0 },
    base_cap: { type: "num", min: 0 },
    eligibility_max_gross: { type: "num", min: 0 },
    applies_flag: { type: "enum", values: ["pf_applicable", "esi_applicable", "pt_applicable"] },
    slabs: { type: "json", check: checkSlabs },
    rounding: { type: "enum", values: ["nearest", "ceil", "floor", "none"] },
    is_active: { type: "bool", nullable: false },
    sort_order: { type: "int", min: 0, max: 10000 },
};

export const DOCUMENT_SPEC = {
    document_type: { type: "text", required: true, max: 80 },
    document_number: { type: "text", max: 80 },
    file_name: { type: "text", required: true, max: 255 },
    storage_key: { type: "text", required: true, max: 1024 },
    issued_on: { type: "date" },
    expires_on: { type: "date" },
};

export const ASSIGNMENT_SPEC = {
    employee_id: { type: "int", min: 1, required: true },
    project_id: { type: "int", min: 1, required: true },
    site_id: { type: "int", min: 1 },
    role_title: { type: "text", max: 100 },
    start_date: { type: "date", required: true },
    end_date: { type: "date" },
    allocation_percent: { type: "num", min: 0.01, max: 100 },
};
