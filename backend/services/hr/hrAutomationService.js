// services/hr/hrAutomationService.js
//
// The daily automation of the HR module. runDailyJobs() executes every job for
// one tenant database; each job runs in its own transaction and is recorded in
// hr_automation_runs, so
//   * one failing job never blocks the others,
//   * a job that already succeeded today is never run twice (also across several
//     app instances: the run row is the lock),
//   * a failed job is retried by the next scheduler tick, up to MAX_ATTEMPTS.
//
// Jobs (in order):
//   attendance      fill unrecorded dates from the calendar and approved leave
//   leave_accrual   monthly/annual accruals, year-end carry forward and lapse
//   approvals       escalate leave / overtime requests that waited too long
//   alerts          probation ends, contract ends, expiring documents, overdue tasks
//   exits           complete exits whose last working date has passed
//   payroll         generate last month's draft on the configured day
//
// `pool` is the tenant pg.Pool (or any object with connect()).

import { addDays, todayIn, toYmd } from "./hrDates.js";
import { boundaryMinutes, getSettings, notify, notifyApprovers, usersWithPermission } from "./hrCommon.js";
import { processAttendance } from "./hrAttendanceService.js";
import { runLeaveAccruals } from "./hrLeaveService.js";
import { autoGeneratePayroll } from "./hrPayrollService.js";
import { completeDueExits } from "./hrExitService.js";

export const MAX_ATTEMPTS = 3;
const STALE_RUNNING_MINUTES = 30;

// ---------------------------------------------------------------------------
// Jobs
// ---------------------------------------------------------------------------

async function attendanceJob(client, companyId, today, settings) {
    const to = addDays(today, -1);
    const from = addDays(today, -Math.max(1, Number(settings.attendance_recompute_days)));
    const r = await processAttendance(client, { companyId, from, to });
    return { from, to, processed: r.processed, skippedLocked: r.skippedLocked, skippedManual: r.skippedManual, projects: r.projects.length };
}

async function leaveAccrualJob(client, companyId, today) {
    return runLeaveAccruals(client, companyId, { today });
}

/** Pending requests older than approval_escalation_hours get escalated once, to everyone who can approve. */
async function approvalsJob(client, companyId, today, settings) {
    const hours = Number(settings.approval_escalation_hours);
    if (!(hours > 0)) return { skipped: "escalation disabled" };
    const cutoff = new Date(Date.now() - hours * 3600000);
    const out = { leave: 0, overtime: 0 };

    const leaves = await client.query(
        `UPDATE hr_leave_requests SET escalated_at = CURRENT_TIMESTAMP
          WHERE company_id = $1 AND status = 'pending' AND escalated_at IS NULL AND created_at < $2
          RETURNING leave_id, employee_id, start_date`, [companyId, cutoff]);
    for (const l of leaves.rows) {
        await notifyApprovers(client, {
            companyId, employeeId: null, permission: "hr_leave:approve", category: "escalation", severity: "warning",
            title: `Leave request #${l.leave_id} has waited over ${hours} h`, body: `Starts ${toYmd(l.start_date)}`,
            refType: "leave", refId: l.leave_id, dedupeKey: `escalate-leave:${l.leave_id}`,
        });
        out.leave++;
    }
    const pendingOt = await client.query(
        `SELECT COUNT(*)::int AS n FROM hr_overtime WHERE company_id = $1 AND status = 'pending' AND created_at < $2`, [companyId, cutoff]);
    if (pendingOt.rows[0].n > 0) {
        await notify(client, {
            companyId, userIds: await usersWithPermission(client, companyId, "hr_overtime:approve"), category: "escalation", severity: "warning",
            title: `${pendingOt.rows[0].n} overtime entr${pendingOt.rows[0].n === 1 ? "y is" : "ies are"} waiting for approval`,
            refType: "overtime", dedupeKey: `escalate-ot:${today}`,
        });
        out.overtime = pendingOt.rows[0].n;
    }
    return out;
}

async function alertsJob(client, companyId, today, settings) {
    const out = { probation: 0, contract: 0, documents: 0, tasks: 0 };
    const hrUsers = await usersWithPermission(client, companyId, "hr_employee:update");

    // probation ending within 7 days or already past: HR decides on confirmation (never automatic)
    const prob = await client.query(
        `SELECT employee_id, employee_code, first_name, last_name, probation_end_date FROM hr_employees
          WHERE company_id = $1 AND is_deleted = FALSE AND status <> 'exited' AND employment_type = 'probation'
            AND confirmation_date IS NULL AND probation_end_date IS NOT NULL AND probation_end_date <= $2`, [companyId, addDays(today, 7)]);
    for (const e of prob.rows) {
        out.probation += await notify(client, {
            companyId, userIds: hrUsers, category: "probation", severity: "action",
            title: `Probation review due: ${e.first_name} ${e.last_name ?? ""} (${e.employee_code})`.replace("  ", " "),
            body: `Probation ends ${toYmd(e.probation_end_date)}. Confirm or extend the employee.`,
            refType: "employee", refId: e.employee_id, dedupeKey: `probation:${e.employee_id}:${toYmd(e.probation_end_date)}`,
        });
    }

    const contracts = await client.query(
        `SELECT employee_id, employee_code, first_name, last_name, contract_end_date FROM hr_employees
          WHERE company_id = $1 AND is_deleted = FALSE AND status <> 'exited' AND contract_end_date IS NOT NULL AND contract_end_date <= $2`,
        [companyId, addDays(today, 15)]);
    for (const e of contracts.rows) {
        out.contract += await notify(client, {
            companyId, userIds: hrUsers, category: "contract_end", severity: "action",
            title: `Contract ends ${toYmd(e.contract_end_date)}: ${e.first_name} ${e.last_name ?? ""} (${e.employee_code})`.replace("  ", " "),
            body: "Renew the contract or record an end-of-contract exit.", refType: "employee", refId: e.employee_id,
            dedupeKey: `contract:${e.employee_id}:${toYmd(e.contract_end_date)}`,
        });
    }

    // documents expiring on / inside the configured alert windows (30, 15, 7 days by default)
    const windows = [...(settings.document_expiry_alert_days ?? [30, 15, 7])].map(Number).sort((a, b) => a - b);
    const widest = windows[windows.length - 1] ?? 30;
    const docs = await client.query(
        `SELECT d.document_id, d.document_type, d.expires_on, e.employee_id, e.first_name, e.last_name, e.employee_code
           FROM hr_employee_documents d JOIN hr_employees e ON e.employee_id = d.employee_id
          WHERE d.company_id = $1 AND d.is_deleted = FALSE AND e.is_deleted = FALSE AND e.status <> 'exited'
            AND d.expires_on IS NOT NULL AND d.expires_on <= $2`, [companyId, addDays(today, widest)]);
    for (const d of docs.rows) {
        const left = Math.round((new Date(`${toYmd(d.expires_on)}T00:00:00Z`) - new Date(`${today}T00:00:00Z`)) / 86400000);
        const bucket = left < 0 ? "expired" : String(windows.find((w) => left <= w));
        out.documents += await notify(client, {
            companyId, userIds: hrUsers, category: "document_expiry", severity: left <= 7 ? "action" : "warning",
            title: `${d.document_type} ${left < 0 ? "expired" : `expires in ${left} day${left === 1 ? "" : "s"}`}: ${d.first_name} ${d.last_name ?? ""} (${d.employee_code})`.replace("  ", " "),
            body: `Expiry date ${toYmd(d.expires_on)}`, refType: "document", refId: d.document_id,
            dedupeKey: `doc:${d.document_id}:${toYmd(d.expires_on)}:${bucket}`,
        });
    }

    const overdue = await client.query(
        `SELECT t.task_id, t.title, t.employee_id, t.assigned_to, e.first_name, e.last_name FROM hr_tasks t
           JOIN hr_employees e ON e.employee_id = t.employee_id
          WHERE t.company_id = $1 AND t.is_deleted = FALSE AND t.status = 'pending' AND t.due_date < $2 AND e.is_deleted = FALSE`, [companyId, today]);
    for (const t of overdue.rows) {
        out.tasks += await notify(client, {
            companyId, userIds: t.assigned_to ? [t.assigned_to] : hrUsers, category: "task_overdue", severity: "warning",
            title: `Overdue: ${t.title}`, body: `${t.first_name} ${t.last_name ?? ""}`.trim(), refType: "task", refId: t.task_id,
            dedupeKey: `task-overdue:${t.task_id}`,
        });
    }
    return out;
}

async function exitsJob(client, companyId, today) {
    return completeDueExits(client, companyId, today);
}

async function payrollJob(client, companyId, today) {
    return autoGeneratePayroll(client, companyId, today);
}

export const JOBS = [
    ["attendance", attendanceJob],
    ["leave_accrual", leaveAccrualJob],
    ["approvals", approvalsJob],
    ["alerts", alertsJob],
    ["exits", exitsJob],
    ["payroll", payrollJob],
];
export const JOB_NAMES = JOBS.map(([n]) => n);

// ---------------------------------------------------------------------------
// Runner
// ---------------------------------------------------------------------------

/**
 * Claims (company, job, date). Returns the run row, or null when the job already
 * succeeded / is running elsewhere / has used all its attempts.
 */
async function claimRun(pool, { companyId, jobName, date, trigger, force }) {
    const r = await pool.query(
        `INSERT INTO hr_automation_runs (company_id, job_name, run_date, trigger)
         VALUES ($1,$2,$3,$4)
         ON CONFLICT (company_id, job_name, run_date) DO UPDATE
            SET status = 'running', attempts = hr_automation_runs.attempts + 1, trigger = EXCLUDED.trigger,
                started_at = CURRENT_TIMESTAMP, finished_at = NULL, error = NULL
          WHERE (hr_automation_runs.status = 'failed' AND hr_automation_runs.attempts < $6)
             OR (hr_automation_runs.status = 'running' AND hr_automation_runs.started_at < CURRENT_TIMESTAMP - INTERVAL '${STALE_RUNNING_MINUTES} minutes')
             OR ($5 AND hr_automation_runs.status <> 'running')
         RETURNING *`,
        [companyId, jobName, date, trigger, force, MAX_ATTEMPTS]);
    return r.rows[0] ?? null;
}

async function runOne(pool, { companyId, jobName, fn, today, settings, trigger, force }) {
    const claim = await claimRun(pool, { companyId, jobName, date: today, trigger, force });
    if (!claim) return { job: jobName, status: "skipped" };

    const client = await pool.connect();
    try {
        await client.query("BEGIN");
        const summary = await fn(client, companyId, today, settings);
        await client.query("COMMIT");
        await pool.query(
            `UPDATE hr_automation_runs SET status = 'success', summary = $2::jsonb, finished_at = CURRENT_TIMESTAMP WHERE run_id = $1`,
            [claim.run_id, JSON.stringify(summary ?? {})]);
        return { job: jobName, status: "success", summary };
    } catch (err) {
        await client.query("ROLLBACK").catch(() => { });
        await pool.query(
            `UPDATE hr_automation_runs SET status = 'failed', error = $2, finished_at = CURRENT_TIMESTAMP WHERE run_id = $1`,
            [claim.run_id, String(err?.message ?? err).slice(0, 2000)]).catch(() => { });
        console.error(`[hr-automation:${companyId}:${jobName}]`, err);
        return { job: jobName, status: "failed", error: err?.message };
    } finally {
        client.release();
    }
}

/**
 * Runs the daily jobs for one tenant.
 * @param {object} opts
 * @param {string[]} [opts.only]   restrict to these job names
 * @param {"schedule"|"manual"} [opts.trigger]
 * @param {boolean} [opts.force]   manual re-run of jobs that already succeeded today
 * @param {string} [opts.today]    override the company-local date (tests)
 */
export async function runDailyJobs(pool, companyId, { only = null, trigger = "schedule", force = false, today = null } = {}) {
    const settings = await getSettings(pool, companyId);
    if (trigger === "schedule" && !settings.automation_enabled) return [{ job: "all", status: "skipped", reason: "automation disabled" }];
    const date = today ?? todayIn(settings.timezone, boundaryMinutes(settings));
    const results = [];
    for (const [jobName, fn] of JOBS) {
        if (only && !only.includes(jobName)) continue;
        results.push(await runOne(pool, { companyId, jobName, fn, today: date, settings, trigger, force }));
    }
    return results;
}

/** True when the company-local clock has passed the configured daily job time. */
export function isDailyJobDue(settings, now = new Date()) {
    const parts = new Intl.DateTimeFormat("en-GB", { timeZone: settings.timezone, hour: "2-digit", minute: "2-digit", hourCycle: "h23" })
        .formatToParts(now);
    const h = Number(parts.find((p) => p.type === "hour").value);
    const m = Number(parts.find((p) => p.type === "minute").value);
    const [jh, jm] = String(settings.daily_job_time).split(":").map(Number);
    return h * 60 + m >= jh * 60 + jm;
}
