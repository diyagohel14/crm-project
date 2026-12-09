// scripts/hrmsMigrate.js
//
// Brings EXISTING tenant databases up to the automated HRMS module:
//   1. runs the HRMS schema migrations (008, 009) and 010/011 schema catch-ups - idempotent
//   2. ensureHrModule(): permissions (granted to Super Admin), settings row, defaults
//   3. (only with --drop-legacy) copies the old employee master into hr_employees,
//      then runs 007_drop_legacy_hrms.sql                        - DESTRUCTIVE for attendance/leave/payroll history
//
//   npm run hrms:migrate                          all active companies
//   npm run hrms:migrate -- --company 3           one company
//   npm run hrms:migrate -- --drop-legacy         also delete the old hrms_* tables (back up first!)
//
// New companies get all of this automatically at provisioning.

import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import { adminPool } from "../config/adminDb.js";
import { getCompanyPool } from "../config/companyPoolManager.js";
import { ensureHrModule } from "../services/hr/hrSetupService.js";
import { importLegacyEmployees } from "../services/hr/hrLegacyImport.js";

const dir = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "sql", "migrations");
const args = process.argv.slice(2);
const dropLegacy = args.includes("--drop-legacy");
const onlyIdx = args.indexOf("--company");
const only = onlyIdx >= 0 ? Number(args[onlyIdx + 1]) : null;

async function legacyRows(pool) {
    const t = await pool.query(`SELECT to_regclass('hrms_employees') AS t`);
    if (!t.rows[0].t) return null;
    const r = await pool.query(`SELECT (SELECT COUNT(*) FROM hrms_employees) AS employees`);
    return Number(r.rows[0].employees);
}

async function main() {
    const companies = (await adminPool.query(
        `SELECT company_id, company_name FROM companies WHERE status = 'active' AND is_deleted = FALSE AND ($1::int IS NULL OR company_id = $1) ORDER BY company_id`,
        [only])).rows;
    if (!companies.length) { console.log("No matching active companies."); return; }

    let failed = 0;
    for (const c of companies) {
        try {
            const pool = await getCompanyPool(c.company_id);
            await pool.query(fs.readFileSync(path.join(dir, "008_hrms_v2.sql"), "utf8"));
            await pool.query(fs.readFileSync(path.join(dir, "009_manual_project_attendance.sql"), "utf8"));
            await pool.query(fs.readFileSync(path.join(dir, "010_master_fields.sql"), "utf8")); // master/lead columns added after provisioning
            await pool.query(fs.readFileSync(path.join(dir, "011_company_profile_files_proforma_converted.sql"), "utf8")); // logo/signature TEXT, proforma converted
            const { firstSetup } = await ensureHrModule(pool, c.company_id);
            const legacy = await legacyRows(pool);
            if (legacy !== null) {
                if (!dropLegacy) {
                    console.log(`- ${c.company_name} (#${c.company_id}): old hrms_* tables found (${legacy} employees). They are left alone; pass --drop-legacy after exporting what you need.`);
                } else {
                    const client = await pool.connect();
                    try {
                        await client.query("BEGIN");
                        const moved = await importLegacyEmployees(client, c.company_id);
                        await client.query("SET LOCAL hr.confirm_drop_legacy = 'yes'");
                        await client.query(fs.readFileSync(path.join(dir, "007_drop_legacy_hrms.sql"), "utf8"));
                        await client.query("COMMIT");
                        console.log(`- ${c.company_name} (#${c.company_id}): old HRMS removed; ${moved.imported} employee record(s) carried over (${moved.skipped} already present). Enter each person's salary before the first payroll.`);
                    } catch (err) {
                        await client.query("ROLLBACK").catch(() => { });
                        throw err;
                    } finally { client.release(); }
                }
            }
            console.log(`✓ ${c.company_name} (#${c.company_id}): HRMS ready${firstSetup ? " (defaults seeded)" : ""}`);
        } catch (err) {
            failed++;
            console.error(`✗ ${c.company_name} (#${c.company_id}): ${err.message}`);
        }
    }
    await adminPool.end();
    process.exit(failed ? 1 : 0);
}

main().catch((err) => { console.error(err); process.exit(1); });