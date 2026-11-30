// services/hr/hrEmployeeService.js
//
// Employee master: create / update / read with private-field protection,
// salary revisions, and the automatic side effects of joining (employee code,
// probation date, onboarding checklist, opening leave accruals).
// Every function takes a pg client so the caller controls the transaction.

import { decrypt, encrypt } from "../../utils/crypto.js";
import { addDays, addMonths, daysInMonth, isYmd, round2, todayIn, toYmd } from "./hrDates.js";
import { boundaryMinutes, getSettings, httpError, reportingTree } from "./hrCommon.js";
import { ONBOARDING_TASKS } from "./hrDefaults.js";
import { nextEmployeeCode } from "./hrSetupService.js";
import { initialiseEmployeeLeave } from "./hrLeaveService.js";

const GENDERS = ["male", "female", "other"];
const CATEGORIES = ["management", "staff", "worker"];
const EMPLOYMENT_TYPES = ["permanent", "probation", "contract", "apprentice", "consultant", "daily_wage"];

/** Plain columns a caller may set (private fields are handled separately). */
const PLAIN_COLUMNS = [
    "first_name", "last_name", "email", "phone", "gender", "date_of_birth", "marital_status", "blood_group", "father_name",
    "employee_category", "employment_type", "joining_date", "probation_end_date", "confirmation_date", "contract_end_date",
    "notice_period_days", "department_id", "designation_id", "branch_id", "shift_id", "work_location_id", "trade_id",
    "reporting_manager_id", "address_line1", "address_line2", "city_id", "state_id", "country_id", "pincode",
    "emergency_contact_name", "emergency_contact_phone", "emergency_contact_relation", "user_id",
];
const DATE_COLUMNS = ["date_of_birth", "joining_date", "probation_end_date", "confirmation_date", "contract_end_date"];
const INT_COLUMNS = [
    "notice_period_days", "department_id", "designation_id", "branch_id", "shift_id", "work_location_id", "trade_id",
    "reporting_manager_id", "city_id", "state_id", "country_id", "user_id",
];
const PRIVATE_PLAIN = ["bank_name", "ifsc_code", "pan_no", "uan_no", "esic_no", "pf_applicable", "esi_applicable", "pt_applicable"];

const text = (v) => {
    if (v === undefined || v === null) return null;
    const s = String(v).trim();
    return s === "" ? null : s;
};

function normalise(input, { partial }) {
    const out = {};
    for (const col of PLAIN_COLUMNS) {
        if (!(col in input)) continue;
        let v = input[col];
        if (INT_COLUMNS.includes(col)) {
            v = v === "" || v == null ? null : Number(v);
            if (v !== null && (!Number.isInteger(v) || v < 0)) throw httpError(400, `${col} must be a whole number`);
        } else if (DATE_COLUMNS.includes(col)) {
            v = text(v);
            if (v !== null && !isYmd(v)) throw httpError(400, `${col} must be a date as YYYY-MM-DD`);
        } else {
            v = text(v);
        }
        out[col] = v;
    }
    if (out.first_name === null || (!partial && !out.first_name)) throw httpError(400, "first_name is required");
    if (!partial && !out.phone) throw httpError(400, "phone is required");
    if (!partial && !out.joining_date) throw httpError(400, "joining_date is required");
    if ("phone" in out && out.phone === null) throw httpError(400, "phone cannot be empty");
    if ("joining_date" in out && out.joining_date === null) throw httpError(400, "joining_date cannot be empty");
    if (out.gender && !GENDERS.includes(out.gender)) throw httpError(400, `gender must be one of ${GENDERS.join(", ")}`);
    if (out.employee_category && !CATEGORIES.includes(out.employee_category)) throw httpError(400, `employee_category must be one of ${CATEGORIES.join(", ")}`);
    if (out.employment_type && !EMPLOYMENT_TYPES.includes(out.employment_type)) throw httpError(400, `employment_type must be one of ${EMPLOYMENT_TYPES.join(", ")}`);
    if (out.email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(out.email)) throw httpError(400, "email is not valid");
    return out;
}

// ---------------------------------------------------------------------------
// Private fields
// ---------------------------------------------------------------------------

const lastFour = (s) => (s ? `${"*".repeat(Math.max(0, String(s).length - 4))}${String(s).slice(-4)}` : null);

/** Hides (or decrypts) the private columns of an employee row. */
export function presentEmployee(row, { includePrivate }) {
    if (!row) return row;
    const { bank_account_enc, aadhaar_enc, ...rest } = row;
    const bank = bank_account_enc ? decrypt(bank_account_enc) : null;
    const aadhaar = aadhaar_enc ? decrypt(aadhaar_enc) : null;
    if (includePrivate) return { ...rest, bank_account_no: bank, aadhaar_no: aadhaar };
    for (const k of ["bank_name", "ifsc_code", "pan_no", "uan_no", "esic_no"]) delete rest[k];
    return { ...rest, bank_account_masked: lastFour(bank), aadhaar_masked: lastFour(aadhaar) };
}

function privateValues(input) {
    const out = {};
    for (const col of PRIVATE_PLAIN) {
        if (!(col in input)) continue;
        out[col] = ["pf_applicable", "esi_applicable", "pt_applicable"].includes(col) ? Boolean(input[col]) : text(input[col]);
    }
    if ("bank_account_no" in input) {
        const v = text(input.bank_account_no);
        if (v && !/^[0-9A-Za-z-]{5,34}$/.test(v)) throw httpError(400, "bank_account_no is not valid");
        out.bank_account_enc = v ? encrypt(v) : null;
    }
    if ("aadhaar_no" in input) {
        const v = text(input.aadhaar_no);
        if (v && !/^\d{12}$/.test(v)) throw httpError(400, "aadhaar_no must be 12 digits");
        out.aadhaar_enc = v ? encrypt(v) : null;
    }
    if (out.ifsc_code) {
        out.ifsc_code = out.ifsc_code.toUpperCase();
        if (!/^[A-Z]{4}0[A-Z0-9]{6}$/.test(out.ifsc_code)) throw httpError(400, "ifsc_code is not valid");
    }
    if (out.pan_no) {
        out.pan_no = out.pan_no.toUpperCase();
        if (!/^[A-Z]{5}\d{4}[A-Z]$/.test(out.pan_no)) throw httpError(400, "pan_no is not valid");
    }
    return out;
}

// ---------------------------------------------------------------------------
// Validation of relations
// ---------------------------------------------------------------------------

async function assertManager(client, companyId, employeeId, managerId) {
    if (managerId == null) return;
    const m = await client.query(
        `SELECT employee_id FROM hr_employees WHERE company_id = $1 AND employee_id = $2 AND is_deleted = FALSE`, [companyId, managerId]);
    if (!m.rows.length) throw httpError(400, "reporting_manager_id does not exist");
    if (employeeId != null) {
        if (managerId === employeeId) throw httpError(400, "An employee cannot report to themselves");
        const below = await reportingTree(client, companyId, employeeId);
        if (below.includes(managerId)) throw httpError(400, "That reporting line would create a loop");
    }
}

async function assertUserFree(client, companyId, userId, employeeId) {
    if (userId == null) return;
    const u = await client.query(
        `SELECT user_id FROM users WHERE company_id = $1 AND user_id = $2 AND is_deleted = FALSE`, [companyId, userId]);
    if (!u.rows.length) throw httpError(400, "user_id does not exist");
    const taken = await client.query(
        `SELECT employee_id FROM hr_employees WHERE company_id = $1 AND user_id = $2 AND is_deleted = FALSE AND employee_id <> COALESCE($3, -1)`,
        [companyId, userId, employeeId]);
    if (taken.rows.length) throw httpError(409, "That ERP user is already linked to another employee");
}

// ---------------------------------------------------------------------------
// Create / update
// ---------------------------------------------------------------------------

async function insertTasks(client, companyId, employeeId, kind, tasks, baseDate, assignedTo = null) {
    for (const t of tasks) {
        await client.query(
            `INSERT INTO hr_tasks (company_id, employee_id, kind, title, due_date, source, task_key, assigned_to)
             VALUES ($1,$2,$3,$4,$5,'auto',$6,$7)
             ON CONFLICT (company_id, employee_id, kind, task_key) WHERE task_key IS NOT NULL DO NOTHING`,
            [companyId, employeeId, kind, t.title, addDays(baseDate, t.dueDays), t.key, assignedTo]);
    }
}
export { insertTasks };

/**
 * Creates an employee. Everything that follows from joining is automatic:
 * code from the Employee series, probation end date and notice period from the
 * policy, the onboarding checklist, the first leave accruals, and (optionally)
 * the first salary revision.
 * @param {object} p
 * @param {object} p.data   employee fields (+ private fields when allowed)
 * @param {object} [p.salary] { effective_from?, pay_basis, gross_monthly | daily_rate | hourly_rate, structure_id?, monthly_tds? }
 * @param {boolean} p.canWritePrivate
 */
export async function createEmployee(client, { companyId, userId, data, salary = null, canWritePrivate = false }) {
    const f = normalise(data, { partial: false });
    const priv = privateValues(data);
    if (Object.keys(priv).length && !canWritePrivate) throw httpError(403, "Bank, PAN, Aadhaar, UAN and ESIC details need the hr_employee:private:update permission");

    const settings = await getSettings(client, companyId);
    const today = todayIn(settings.timezone, boundaryMinutes(settings));
    f.employment_type ??= Number(settings.probation_months) > 0 ? "probation" : "permanent";
    f.employee_category ??= f.employment_type === "daily_wage" ? "worker" : "staff"; // daily-wage people are site workers unless said otherwise
    if (f.employment_type === "probation" && !f.probation_end_date && Number(settings.probation_months) > 0) {
        const j = addMonths(Number(f.joining_date.slice(0, 4)), Number(f.joining_date.slice(5, 7)), Number(settings.probation_months));
        const day = Math.min(Number(f.joining_date.slice(8, 10)), daysInMonth(j.year, j.month));
        f.probation_end_date = `${j.year}-${String(j.month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
    }
    f.notice_period_days ??= Number(settings.default_notice_days);
    if (f.contract_end_date && f.contract_end_date < f.joining_date) throw httpError(400, "contract_end_date is before joining_date");
    await assertManager(client, companyId, null, f.reporting_manager_id ?? null);
    await assertUserFree(client, companyId, f.user_id ?? null, null);

    const code = await nextEmployeeCode(client, companyId, userId);
    const cols = { ...f, ...priv, employee_code: code, company_id: companyId, created_by: userId };
    const keys = Object.keys(cols);
    const r = await client.query(
        `INSERT INTO hr_employees (${keys.join(", ")}) VALUES (${keys.map((_, i) => `$${i + 1}`).join(", ")}) RETURNING *`,
        keys.map((k) => cols[k]));
    const emp = r.rows[0];

    if (salary) await addSalaryRevision(client, { companyId, userId, employeeId: emp.employee_id, ...salary });
    await insertTasks(client, companyId, emp.employee_id, "onboarding", ONBOARDING_TASKS, f.joining_date);
    await initialiseEmployeeLeave(client, companyId, emp.employee_id, today);
    return emp;
}

export async function updateEmployee(client, { companyId, employeeId, data, canWritePrivate = false }) {
    const cur = (await client.query(
        `SELECT * FROM hr_employees WHERE company_id = $1 AND employee_id = $2 AND is_deleted = FALSE FOR UPDATE`, [companyId, employeeId])).rows[0];
    if (!cur) throw httpError(404, "Employee not found");
    if (cur.status === "exited") throw httpError(409, "An exited employee's record is read-only");

    const f = normalise(data, { partial: true });
    const priv = privateValues(data);
    if (Object.keys(priv).length && !canWritePrivate) throw httpError(403, "Bank, PAN, Aadhaar, UAN and ESIC details need the hr_employee:private:update permission");
    if ("reporting_manager_id" in f) await assertManager(client, companyId, employeeId, f.reporting_manager_id);
    if ("user_id" in f) await assertUserFree(client, companyId, f.user_id, employeeId);

    const joining = f.joining_date ?? toYmd(cur.joining_date);
    if ("joining_date" in f && f.joining_date !== toYmd(cur.joining_date)) {
        const used = await client.query(
            `SELECT 1 FROM hr_payroll_items WHERE company_id = $1 AND employee_id = $2 LIMIT 1`, [companyId, employeeId]);
        if (used.rows.length) throw httpError(409, "The joining date cannot change after the employee has been through payroll");
    }
    if (cur.exit_date && joining > toYmd(cur.exit_date)) throw httpError(400, "joining_date is after the exit date");

    const cols = { ...f, ...priv };
    const keys = Object.keys(cols);
    if (!keys.length) return cur;
    const r = await client.query(
        `UPDATE hr_employees SET ${keys.map((k, i) => `${k} = $${i + 3}`).join(", ")}, updated_at = CURRENT_TIMESTAMP
          WHERE company_id = $1 AND employee_id = $2 RETURNING *`,
        [companyId, employeeId, ...keys.map((k) => cols[k])]);

    // a joining-date change moves nothing already processed; refresh accruals for the new window
    if ("joining_date" in f) {
        const settings = await getSettings(client, companyId);
        await initialiseEmployeeLeave(client, companyId, employeeId, todayIn(settings.timezone, boundaryMinutes(settings)));
    }
    return r.rows[0];
}

/** Soft delete, only for an employee who never reached payroll or attendance. */
export async function deleteEmployee(client, { companyId, employeeId }) {
    const used = await client.query(
        `SELECT (SELECT COUNT(*) FROM hr_payroll_items WHERE company_id = $1 AND employee_id = $2)
              + (SELECT COUNT(*) FROM hr_attendance WHERE company_id = $1 AND employee_id = $2) AS n`, [companyId, employeeId]);
    if (Number(used.rows[0].n) > 0) throw httpError(409, "This employee has attendance or payroll history; record an exit instead of deleting");
    const reports = await client.query(
        `SELECT 1 FROM hr_employees WHERE company_id = $1 AND reporting_manager_id = $2 AND is_deleted = FALSE LIMIT 1`, [companyId, employeeId]);
    if (reports.rows.length) throw httpError(409, "Other employees report to this person; reassign them first");
    const r = await client.query(
        `UPDATE hr_employees SET is_deleted = TRUE, updated_at = CURRENT_TIMESTAMP WHERE company_id = $1 AND employee_id = $2 AND is_deleted = FALSE RETURNING employee_id`,
        [companyId, employeeId]);
    if (!r.rows.length) throw httpError(404, "Employee not found");
    await client.query(`UPDATE hr_tasks SET is_deleted = TRUE WHERE company_id = $1 AND employee_id = $2`, [companyId, employeeId]);
    return { ok: true };
}

// ---------------------------------------------------------------------------
// Salary
// ---------------------------------------------------------------------------

/**
 * Adds a salary revision. A revision cannot start inside a month whose payroll
 * is already approved (use a payroll adjustment for back pay instead).
 */
export async function addSalaryRevision(client, { companyId, userId, employeeId, effective_from, pay_basis = "monthly", gross_monthly = 0, daily_rate = 0, hourly_rate = 0, structure_id = null, monthly_tds = 0, reason = null }) {
    const emp = (await client.query(
        `SELECT employee_id, joining_date FROM hr_employees WHERE company_id = $1 AND employee_id = $2 AND is_deleted = FALSE`, [companyId, employeeId])).rows[0];
    if (!emp) throw httpError(404, "Employee not found");
    const from = effective_from ?? toYmd(emp.joining_date);
    if (!isYmd(from)) throw httpError(400, "effective_from must be YYYY-MM-DD");
    if (!["monthly", "daily", "hourly"].includes(pay_basis)) throw httpError(400, "pay_basis must be monthly, daily or hourly");
    const amount = { monthly: gross_monthly, daily: daily_rate, hourly: hourly_rate }[pay_basis];
    if (!(Number(amount) > 0)) throw httpError(400, `${{ monthly: "gross_monthly", daily: "daily_rate", hourly: "hourly_rate" }[pay_basis]} must be greater than zero`);
    if (from < toYmd(emp.joining_date)) throw httpError(400, "A salary cannot start before the joining date");
    if (Number(monthly_tds) < 0) throw httpError(400, "monthly_tds cannot be negative");
    if (structure_id != null) {
        const s = await client.query(`SELECT 1 FROM hr_salary_structures WHERE company_id = $1 AND structure_id = $2 AND is_active`, [companyId, structure_id]);
        if (!s.rows.length) throw httpError(400, "structure_id does not exist");
    }
    const locked = await client.query(
        `SELECT 1 FROM hr_payroll_runs WHERE company_id = $1 AND status IN ('approved','paid')
            AND period_end >= $2`, [companyId, from]);
    if (locked.rows.length) throw httpError(409, "That date falls in a month with approved payroll; use a payroll adjustment for back pay");
    const r = await client.query(
        `INSERT INTO hr_employee_salary (company_id, employee_id, effective_from, pay_basis, gross_monthly, daily_rate, hourly_rate, structure_id, monthly_tds, reason, created_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
         ON CONFLICT (company_id, employee_id, effective_from) DO UPDATE
            SET pay_basis = EXCLUDED.pay_basis, gross_monthly = EXCLUDED.gross_monthly, daily_rate = EXCLUDED.daily_rate,
                hourly_rate = EXCLUDED.hourly_rate, structure_id = EXCLUDED.structure_id, monthly_tds = EXCLUDED.monthly_tds,
                reason = EXCLUDED.reason, created_by = EXCLUDED.created_by
         RETURNING *`,
        [companyId, employeeId, from, pay_basis, pay_basis === "monthly" ? round2(gross_monthly) : 0, pay_basis === "daily" ? round2(daily_rate) : 0,
            pay_basis === "hourly" ? round2(hourly_rate) : 0, structure_id, round2(monthly_tds), reason, userId]);
    return r.rows[0];
}

// ---------------------------------------------------------------------------
// Reads
// ---------------------------------------------------------------------------

const NAME = `NULLIF(TRIM(CONCAT_WS(' ', e.first_name, e.last_name)), '')`;
const LIST_SELECT = `
    e.*, ${NAME} AS full_name, d.department_name, g.designation_name, b.branch_name, s.shift_name,
    NULLIF(TRIM(CONCAT_WS(' ', m.first_name, m.last_name)), '') AS manager_name, wl.location_name AS work_location_name`;
const LIST_JOINS = `
    FROM hr_employees e
    LEFT JOIN departments d ON d.department_id = e.department_id
    LEFT JOIN designations g ON g.designation_id = e.designation_id
    LEFT JOIN branch_mst b ON b.branch_id = e.branch_id
    LEFT JOIN shift_master s ON s.shift_id = e.shift_id
    LEFT JOIN hr_employees m ON m.employee_id = e.reporting_manager_id
    LEFT JOIN hr_work_locations wl ON wl.location_id = e.work_location_id`;

export async function getEmployee(client, { companyId, employeeId, includePrivate = false }) {
    const r = await client.query(
        `SELECT ${LIST_SELECT} ${LIST_JOINS} WHERE e.company_id = $1 AND e.employee_id = $2 AND e.is_deleted = FALSE`, [companyId, employeeId]);
    if (!r.rows.length) throw httpError(404, "Employee not found");
    return presentEmployee(r.rows[0], { includePrivate });
}

/**
 * @param {number[]|null} scopeIds employee ids the caller may see, or null for everyone
 */
export async function listEmployees(client, { companyId, scopeIds = null, status, departmentId, branchId, managerId, category, search, limit = 200, offset = 0, includePrivate = false }) {
    const where = ["e.company_id = $1", "e.is_deleted = FALSE"];
    const params = [companyId];
    const add = (sql, v) => { params.push(v); where.push(sql.replace("?", `$${params.length}`)); };
    if (scopeIds) add("e.employee_id = ANY(?::int[])", scopeIds);
    if (status) add("e.status = ?", status);
    if (departmentId) add("e.department_id = ?", Number(departmentId));
    if (branchId) add("e.branch_id = ?", Number(branchId));
    if (managerId) add("e.reporting_manager_id = ?", Number(managerId));
    if (category) add("e.employee_category = ?", category);
    if (search) add(`(e.employee_code ILIKE ? OR ${NAME} ILIKE ? OR e.phone ILIKE ?)`.replaceAll("?", "$" + (params.length + 1)), `%${search}%`);
    params.push(limit, offset);
    const r = await client.query(
        `SELECT ${LIST_SELECT}, COUNT(*) OVER()::int AS total_count ${LIST_JOINS}
          WHERE ${where.join(" AND ")} ORDER BY e.employee_code LIMIT $${params.length - 1} OFFSET $${params.length}`, params);
    return {
        total: r.rows[0]?.total_count ?? 0,
        rows: r.rows.map(({ total_count, ...row }) => presentEmployee(row, { includePrivate })),
    };
}
