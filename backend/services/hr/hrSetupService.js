// services/hr/hrSetupService.js
//
// ensureHrModule() makes one tenant database ready for the HR module and is
// safe to call any number of times (boot, provisioning, migration script):
//
//   * every permission in constants/hrPermissions.js exists and is granted to
//     the company's Super Admin role/users (so new permissions ship by deploy)
//   * the hr_settings row exists
//   * on FIRST setup only, default leave types, salary components, the
//     standard salary structure and statutory rules are seeded. After that HR
//     owns them; a deleted default is never resurrected.
//
// `db` is a pg Pool or PoolClient.

import { HR_PERMISSIONS } from "../../constants/hrPermissions.js";
import { DOCUMENT_TYPES } from "../../constants/documentTypes.js";
import {
    DEFAULT_COMPONENTS, DEFAULT_LEAVE_TYPES, DEFAULT_STATUTORY_RULES, DEFAULT_STRUCTURE,
} from "./hrDefaults.js";

export async function ensureHrPermissions(db, companyId) {
    for (const { permissionName, moduleName } of HR_PERMISSIONS) {
        await db.query(
            `INSERT INTO permissions (permission_name, module_name, status, company_id)
             SELECT $1::varchar, $2::varchar, TRUE, $3::int
              WHERE NOT EXISTS (SELECT 1 FROM permissions WHERE permission_name = $1::varchar AND company_id = $3::int)`,
            [permissionName, moduleName, companyId]
        );
    }
    const names = HR_PERMISSIONS.map((p) => p.permissionName);
    await db.query(
        `INSERT INTO role_permissions (role_id, permission_id, is_allowed, company_id)
         SELECT r.role_id, p.permission_id, TRUE, $1
           FROM roles r
           JOIN permissions p ON p.company_id = $1 AND p.permission_name = ANY($2::text[])
          WHERE r.company_id = $1 AND r.role_name = 'Super Admin' AND r.is_deleted = FALSE
            AND NOT EXISTS (SELECT 1 FROM role_permissions x
                             WHERE x.role_id = r.role_id AND x.permission_id = p.permission_id AND x.company_id = $1)`,
        [companyId, names]
    );
    await db.query(
        `INSERT INTO user_permissions (user_id, permission_id, is_allowed, company_id)
         SELECT u.user_id, p.permission_id, TRUE, $1
           FROM users u
           JOIN roles r ON r.role_id = u.role_id AND r.role_name = 'Super Admin'
           JOIN permissions p ON p.company_id = $1 AND p.permission_name = ANY($2::text[])
          WHERE u.company_id = $1 AND u.is_deleted = FALSE
            AND NOT EXISTS (SELECT 1 FROM user_permissions x
                             WHERE x.user_id = u.user_id AND x.permission_id = p.permission_id AND x.company_id = $1)`,
        [companyId, names]
    );
}

async function seedDefaults(db, companyId) {
    for (const t of DEFAULT_LEAVE_TYPES) {
        await db.query(
            `INSERT INTO hr_leave_types
               (company_id, code, name, is_paid, tracks_balance, annual_quota, accrual_method, min_service_days,
                carry_forward, carry_forward_max, max_balance, encashable, half_day_allowed, max_consecutive_days,
                doc_required_after_days, count_weekoffs, gender_restriction, is_comp_off, sort_order)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19)
             ON CONFLICT (company_id, code) DO NOTHING`,
            [companyId, t.code, t.name, t.is_paid ?? true, t.tracks_balance ?? true, t.annual_quota ?? 0,
                t.accrual_method ?? "monthly", t.min_service_days ?? 0, t.carry_forward ?? false, t.carry_forward_max ?? null,
                t.max_balance ?? null, t.encashable ?? false, t.half_day_allowed ?? true, t.max_consecutive_days ?? null,
                t.doc_required_after_days ?? null, t.count_weekoffs ?? false, t.gender_restriction ?? null,
                t.is_comp_off ?? false, t.sort_order ?? 100]
        );
    }
    for (const c of DEFAULT_COMPONENTS) {
        await db.query(
            `INSERT INTO hr_salary_components
               (company_id, code, name, component_type, is_basic, include_in_pf_wage, include_in_esi_wage, is_taxable, sort_order)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
             ON CONFLICT (company_id, code) DO NOTHING`,
            [companyId, c.code, c.name, c.component_type, c.is_basic ?? false, c.include_in_pf_wage ?? false,
                c.include_in_esi_wage ?? true, c.is_taxable ?? true, c.sort_order ?? 100]
        );
    }
    const s = await db.query(
        `INSERT INTO hr_salary_structures (company_id, name, description, is_default)
         VALUES ($1,$2,$3,$4)
         ON CONFLICT (company_id, name) DO UPDATE SET name = EXCLUDED.name
         RETURNING structure_id`,
        [companyId, DEFAULT_STRUCTURE.name, DEFAULT_STRUCTURE.description, DEFAULT_STRUCTURE.is_default]
    );
    for (const l of DEFAULT_STRUCTURE.lines) {
        await db.query(
            `INSERT INTO hr_salary_structure_lines (structure_id, component_id, calc_type, value, company_id)
             SELECT $1, component_id, $3, $4, $5 FROM hr_salary_components WHERE company_id = $5 AND code = $2
             ON CONFLICT (structure_id, component_id) DO NOTHING`,
            [s.rows[0].structure_id, l.code, l.calc_type, l.value, companyId]
        );
    }
    for (const r of DEFAULT_STATUTORY_RULES) {
        await db.query(
            `INSERT INTO hr_statutory_rules
               (company_id, code, name, party, base, method, rate, base_cap, eligibility_max_gross, applies_flag, slabs, rounding, sort_order)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11::jsonb,$12,$13)
             ON CONFLICT (company_id, code) DO NOTHING`,
            [companyId, r.code, r.name, r.party, r.base, r.method, r.rate ?? 0, r.base_cap ?? null,
                r.eligibility_max_gross ?? null, r.applies_flag ?? null, JSON.stringify(r.slabs ?? []),
                r.rounding ?? "nearest", r.sort_order ?? 100]
        );
    }
}

/** Idempotent. Returns { firstSetup }. */
export async function ensureHrModule(db, companyId) {
    await ensureHrPermissions(db, companyId);
    const inserted = await db.query(
        `INSERT INTO hr_settings (company_id) VALUES ($1) ON CONFLICT (company_id) DO NOTHING RETURNING company_id`,
        [companyId]
    );
    const firstSetup = inserted.rows.length > 0;
    if (firstSetup) await seedDefaults(db, companyId);
    return { firstSetup };
}

/**
 * Next employee code from the shared Employee document series (EMP/00001).
 * The same series numbers ERP users, so codes already used by a user or an
 * employee are skipped. Run inside the caller's transaction.
 */
export async function nextEmployeeCode(client, companyId, userId) {
    for (let attempt = 0; attempt < 50; attempt++) {
        const sel = await client.query(
            `SELECT sequence_id, current_number, prefix, postfix, padding_length
               FROM document_series
              WHERE document_type_id = $1 AND company_id = $2 AND status = 'active' AND is_deleted = FALSE
              ORDER BY sequence_id LIMIT 1 FOR UPDATE`,
            [DOCUMENT_TYPES.EMPLOYEE, companyId]
        );
        let row = sel.rows[0];
        if (!row) {
            const type = await client.query(
                `SELECT 1 FROM document_type WHERE doc_type_id = $1 AND company_id = $2`, [DOCUMENT_TYPES.EMPLOYEE, companyId]);
            if (!type.rows.length) {
                await client.query(
                    `INSERT INTO document_type (doc_type_id, document_type_name, company_id, user_id) VALUES ($1,'Employee',$2,$3)`,
                    [DOCUMENT_TYPES.EMPLOYEE, companyId, userId]);
            }
            const ins = await client.query(
                `INSERT INTO document_series (document_type_id, prefix, postfix, current_number, padding_length, status, company_id, user_id)
                 VALUES ($1,'EMP/','',0,5,'active',$2,$3)
                 RETURNING sequence_id, current_number, prefix, postfix, padding_length`,
                [DOCUMENT_TYPES.EMPLOYEE, companyId, userId]
            );
            row = ins.rows[0];
        }
        const next = Number(row.current_number || 0) + 1;
        await client.query(`UPDATE document_series SET current_number = $1 WHERE sequence_id = $2`, [next, row.sequence_id]);
        const code = `${row.prefix ?? ""}${String(next).padStart(row.padding_length ?? 5, "0")}${row.postfix ?? ""}`;
        const clash = await client.query(
            `SELECT 1 FROM hr_employees WHERE company_id = $1 AND employee_code = $2
             UNION ALL SELECT 1 FROM users WHERE company_id = $1 AND employee_id = $2 LIMIT 1`,
            [companyId, code]
        );
        if (!clash.rows.length) return code;
    }
    throw new Error("Could not allocate an employee code");
}
