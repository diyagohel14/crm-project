# Teton Projects HRMS

Automated HR module for Teton Projects Pvt Ltd, mounted at `/api/hrms`. It replaces the old `hrms_*` module completely. Tables are prefixed `hr_`, permissions `hr_*`.

## What runs by itself

A scheduler starts with the API (`services/hr/hrScheduler.js`). Every 5 minutes it checks each active company; once the company-local clock passes `hr_settings.daily_job_time` (default 01:00) it runs the daily jobs. Each job runs in its own transaction and is recorded in `hr_automation_runs`, so a job never runs twice for the same company and day, even with several app instances, and a failed job is retried (3 attempts).

| Job | What it does |
|---|---|
| `attendance` | Fills unrecorded dates from the company calendar and approved leave for the last `attendance_recompute_days`. Unmarked working days become absent; manual attendance and payroll-locked days are never overwritten. |
| `leave_accrual` | Monthly and annual accruals, year-end carry-forward and lapse. Comp-off is credited from a manual off-day attendance record when `offday_work_policy` is `comp_off`. |
| `approvals` | Escalates leave and overtime requests waiting longer than `approval_escalation_hours`. |
| `alerts` | Probation ending, contract ending, expiring documents (30/15/7 days), overdue onboarding/offboarding tasks. Notifications are de-duplicated. |
| `exits` | Completes approved exits on the last working date, marks the employee exited, deactivates the ERP login and cancels pending leave requests dated after the last day. |
| `payroll` | On `payroll_generate_day`, generates last month's **draft** payroll. |

Payroll is never approved or paid automatically: approval needs a different user from the one who generated it (`payroll_enforce_maker_checker`), then payments are recorded. Approved timesheets feed project labour cost automatically (`timesheet_auto_post`).

Set `HR_SCHEDULER=off` to disable the scheduler in a process (for example when a separate worker runs it). HR can trigger it by hand with `POST /api/hrms/automation/run`.

## Configuration

Everything is a row in `hr_settings` (one per company, edited through `PUT /settings`): timezone, weekly offs and alternate Saturdays, shift hours, grace minutes, half-day/full-day thresholds, overtime rules, leave year start, probation and notice periods, gratuity, payroll day basis, costing rules, and the automation switches. New companies get Indian-company starting points: leave types (CL, SL, EL, ML, CO, LOP), salary components and a standard structure, and statutory rules (PF, ESI, Gujarat-style professional tax). **These are defaults, not advice: have your payroll consultant confirm statutory rates, wage ceilings and PT slabs before the first payroll.**

## API

All routes need a login. Self-service routes (`/me/*`, own leave, own payslip, own resignation) need only `hr_self:access`. Everything else needs the permission shown in `routes/hrRoutes.js`; list endpoints are limited to the caller's reporting line unless they hold `hr_scope:all`.

- Setup: `/settings`, `/work-locations`, `/salary-components`, `/salary-structures`, `/statutory-rules`, `/leave-types`
- People: `/employees` (+ `/salary`, `/documents`), `/tasks`, `/assignments`
- Attendance: `GET /attendance`, `PUT /attendance/mark`, `DELETE /attendance/mark`, `/attendance/summary`, `/overtime`
- Leave: `/leave-requests`, `/leave-balances`
- Project labour: `GET|POST /projects/:projectId/labour-attendance`, `/timesheets`, `/projects/:projectId/labour-cost`
- Payroll: `/payroll`, `/payslips/:itemId` (+ `/pdf`), `/payroll-adjustments`, `/loans`
- Exits and final settlement: `/exits`
- Insight: `/analytics`, `/notifications`, `/automation/runs`

Bank account and Aadhaar numbers are encrypted at rest and returned only with `hr_employee:private:view`.

### Manual attendance and project labour

`PUT /attendance/mark` records or updates one employee's daily status. Required fields are `employee_id`, `date` (`YYYY-MM-DD`), `status` (`present`, `half_day`, or `absent`), and a non-empty `remarks` value. Optional `worked_hours` must be between 0 and 24; when supplied, present and half-day hours must match the configured full-day and half-day thresholds. `project_id` and an optional `site_id` associate hours with a company project. Approved leave and approved payroll days cannot be overwritten.

Project/site attendance uses `POST /projects/:projectId/labour-attendance` with a date and an `entries` array (1-250 unique worker employees). Each entry has `employee_id`, `status`, `remarks`, optional `worked_hours`, and optional `site_id`; a top-level `site_id` can be used for the whole batch. The endpoint validates worker category, active project/site ownership and employment dates, saves the batch atomically, and posts labour timesheets/costs. Read the resulting records with `GET /projects/:projectId/labour-attendance`.

Manual attendance is the payroll input: payroll generation fills missing dates as absent or approved leave, calculates payable/loss-of-pay days and approved overtime, and locks attendance when the run is approved. Project timesheets are posted from recorded hours and the employee's project assignment or explicitly selected project/site. Existing punch tables and punch-derived attendance history are retained and not overwritten; new companies do not create punch tables, and punch capture APIs are no longer active.

## Database

- New companies: `02_company_db_schema.sql`, then `migrations/008_hrms_v2.sql`, `migrations/009_manual_project_attendance.sql`, and `ensureHrModule()` run automatically at provisioning (permissions, Super Admin grants, settings and defaults).
- Existing companies: back up each tenant database, then

```bash
cd backend
npm run hrms:migrate                    # all active companies: creates hr_* tables, permissions, defaults
npm run hrms:migrate -- --company 3     # one company
npm run hrms:migrate -- --drop-legacy   # also copy old employees into hr_employees, then DROP the old hrms_* tables
```

`--drop-legacy` is destructive: old attendance, leave, payroll, timesheet, training and appraisal history is deleted (only the employee master is carried over, without salaries). Export what you need first. The API also tops up permissions and settings for every company at boot.

## Not included

Recruitment, training/appraisal and bank-file integrations from the old module were not rebuilt. Document files are stored as metadata and storage keys only.
