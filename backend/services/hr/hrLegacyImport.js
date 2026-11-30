// services/hr/hrLegacyImport.js
//
// One-off helper used by scripts/hrmsMigrate.js --drop-legacy: copies the
// PEOPLE records of the removed HRMS module (hrms_employees) into the new
// hr_employees table before the legacy tables are dropped, so the employee
// master survives the switch. Attendance, leave, payroll and timesheet history
// of the old module is NOT carried over (the new engines own those), and no
// salary is invented: HR must enter each person's salary before the first
// payroll run (payroll reports "No salary on file" until then).
//
// Idempotent: employees whose code already exists in hr_employees are skipped.

import { encrypt } from "../../utils/crypto.js";

const EMPLOYMENT_TYPES = {
    full_time: "permanent", permanent: "permanent", regular: "permanent",
    probation: "probation", probationer: "probation",
    contract: "contract", contractor: "contract", part_time: "contract", temporary: "contract",
    intern: "apprentice", internship: "apprentice", apprentice: "apprentice", trainee: "apprentice",
    consultant: "consultant", daily_wage: "daily_wage", daily: "daily_wage", labour: "daily_wage",
};

export const mapEmploymentType = (v) => EMPLOYMENT_TYPES[String(v ?? "").trim().toLowerCase().replace(/[\s-]+/g, "_")] ?? "permanent";
export const mapGender = (v) => {
    const g = String(v ?? "").trim().toLowerCase();
    return ["male", "female", "other"].includes(g) ? g : null;
};
export const mapStatus = (v) => (String(v ?? "active").trim().toLowerCase() === "active" ? "active" : "exited");
const cut = (v, n) => (v == null ? null : String(v).slice(0, n));

/** @returns {Promise<{imported:number, skipped:number}>} */
export async function importLegacyEmployees(client, companyId) {
    const legacy = (await client.query(
        `SELECT * FROM hrms_employees WHERE company_id = $1 AND COALESCE(is_deleted, FALSE) = FALSE ORDER BY employee_id`, [companyId])).rows;
    let imported = 0;
    let skipped = 0;
    const byLegacyId = new Map();

    for (const e of legacy) {
        const dup = await client.query(`SELECT employee_id FROM hr_employees WHERE company_id = $1 AND employee_code = $2`, [companyId, cut(e.employee_code, 30)]);
        if (dup.rows.length) { byLegacyId.set(e.employee_id, dup.rows[0].employee_id); skipped++; continue; }

        const status = mapStatus(e.status);
        const joining = e.joining_date ?? e.created_at ?? new Date();
        const userTaken = e.user_id
            ? (await client.query(`SELECT 1 FROM hr_employees WHERE company_id = $1 AND user_id = $2 AND is_deleted = FALSE`, [companyId, e.user_id])).rows.length > 0
            : false;
        const r = await client.query(
            `INSERT INTO hr_employees
               (company_id, employee_code, user_id, first_name, last_name, email, phone, gender, date_of_birth, employment_type, joining_date,
                status, exit_date, department_id, designation_id, branch_id, shift_id, address_line1, city_id, state_id, country_id, pincode,
                emergency_contact_name, emergency_contact_phone, bank_name, bank_account_enc, ifsc_code, pan_no, created_by)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11::date,$12::varchar,
                     CASE WHEN $12::varchar = 'exited' THEN GREATEST($11::date, CURRENT_DATE) END,
                     $13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24,$25,$26,$27,$28)
             RETURNING employee_id`,
            [companyId, cut(e.employee_code, 30), userTaken ? null : e.user_id ?? null, cut(e.first_name, 100) || "Unknown", cut(e.last_name, 100),
                cut(e.email, 150), cut(e.phone, 20) || "-", mapGender(e.gender), e.date_of_birth ?? null, mapEmploymentType(e.employment_type), joining,
                status, e.department_id ?? null, e.designation_id ?? null, e.branch_id ?? null, e.shift_id ?? null, cut(e.address_line1, 255),
                e.city_id ?? null, e.state_id ?? null, e.country_id ?? null, cut(e.pincode, 10), cut(e.emergency_contact_name, 100),
                cut(e.emergency_contact_phone, 20), cut(e.bank_name, 100), e.bank_account_no ? encrypt(String(e.bank_account_no)) : null,
                cut(e.ifsc_code, 20), cut(e.tax_id, 20), e.created_by ?? null]);
        byLegacyId.set(e.employee_id, r.rows[0].employee_id);
        imported++;
    }

    // second pass: the old module pointed at the manager's login; the new one points at the manager's employee record
    for (const e of legacy) {
        if (!e.manager_user_id) continue;
        await client.query(
            `UPDATE hr_employees x SET reporting_manager_id = m.employee_id
               FROM hr_employees m
              WHERE x.employee_id = $1 AND m.company_id = $2 AND m.user_id = $3 AND m.is_deleted = FALSE AND m.employee_id <> x.employee_id
                AND x.reporting_manager_id IS NULL`,
            [byLegacyId.get(e.employee_id), companyId, e.manager_user_id]);
    }
    return { imported, skipped };
}
