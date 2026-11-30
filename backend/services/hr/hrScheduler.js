// services/hr/hrScheduler.js
//
// In-process scheduler for the HR automation. Every TICK_MS it looks at each
// active company, and when the company-local clock has passed its configured
// daily job time it runs hrAutomationService.runDailyJobs(). That function is
// idempotent per (company, job, day), so several app instances, restarts and
// the 5-minute polling are all safe.
//
// Disable with HR_SCHEDULER=off (e.g. when a separate worker runs the jobs).

import { adminPool } from "../../config/adminDb.js";
import { getCompanyPool } from "../../config/companyPoolManager.js";
import { ensureHrModule } from "./hrSetupService.js";
import { getSettings } from "./hrCommon.js";
import { isDailyJobDue, runDailyJobs } from "./hrAutomationService.js";

const TICK_MS = 5 * 60 * 1000;
let timer = null;
let running = false;

async function activeCompanyIds() {
    const r = await adminPool.query(`SELECT company_id FROM companies WHERE status = 'active' AND is_deleted = FALSE ORDER BY company_id`);
    return r.rows.map((x) => x.company_id);
}

/** Boot step: make sure every tenant has the HR permissions/settings/defaults. Tenants without the HR tables are skipped with a warning. */
export async function prepareTenants(log = console) {
    for (const companyId of await activeCompanyIds()) {
        try {
            const pool = await getCompanyPool(companyId);
            const t = await pool.query(`SELECT to_regclass('hr_settings') AS t`);
            if (!t.rows[0].t) {
                log.warn(`[hr] company ${companyId}: HR tables missing - run "npm run hrms:migrate"`);
                continue;
            }
            await ensureHrModule(pool, companyId);
        } catch (err) {
            log.error(`[hr] company ${companyId}: setup failed`, err);
        }
    }
}

export async function tick(now = new Date(), log = console) {
    if (running) return { skipped: "previous tick still running" };
    running = true;
    const ran = [];
    try {
        for (const companyId of await activeCompanyIds()) {
            try {
                const pool = await getCompanyPool(companyId);
                const t = await pool.query(`SELECT to_regclass('hr_settings') AS t`);
                if (!t.rows[0].t) continue;
                const settings = await getSettings(pool, companyId).catch(() => null);
                if (!settings || !settings.automation_enabled || !isDailyJobDue(settings, now)) continue;
                const results = await runDailyJobs(pool, companyId, { trigger: "schedule" });
                if (results.some((r) => r.status !== "skipped")) ran.push({ companyId, results });
            } catch (err) {
                log.error(`[hr] company ${companyId}: scheduler error`, err);
            }
        }
    } finally {
        running = false;
    }
    return { ran };
}

export function startHrScheduler(log = console) {
    if (process.env.HR_SCHEDULER === "off" || process.env.NODE_ENV === "test") {
        log.log("[hr] scheduler disabled");
        return null;
    }
    if (timer) return timer;
    prepareTenants(log).then(() => tick(new Date(), log)).catch((err) => log.error("[hr] scheduler start failed", err));
    timer = setInterval(() => { tick(new Date(), log).catch((err) => log.error("[hr] tick failed", err)); }, TICK_MS);
    timer.unref?.();
    log.log(`[hr] automation scheduler started (every ${TICK_MS / 60000} min)`);
    return timer;
}

export function stopHrScheduler() {
    if (timer) clearInterval(timer);
    timer = null;
}
