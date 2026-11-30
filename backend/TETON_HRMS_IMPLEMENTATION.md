# Teton Projects HRMS: Implementation Notes

This file used to describe the old `hrms_*` module (routes such as `/leave-requests`, `/project-timesheets`,
permissions such as `hrms_employee:view`). That module was removed. Do not use the old endpoint or permission names.

The current module is documented in [HRMS.md](./HRMS.md):

- Tables: `hr_*` (created by `sql/migrations/008_hrms_v2.sql` and `009_manual_project_attendance.sql`).
- Routes: all under `/api/hrms`, permissions `hr_*:*`.
- Upgrading a company that used an older 008: run `npm run hrms:migrate`. It is safe to repeat.

## Teton workflow notes

- Project labour: `POST /api/hrms/projects/:projectId/labour-attendance` (up to 250 workers, all or nothing).
  Each present or half-day worker needs a salary on file (`POST /api/hrms/employees/:id/salary`). Without one the
  attendance is saved, no timesheet or project cost is posted, and the response lists the worker under `warnings`.
- Employees with `employment_type: "daily_wage"` default to `employee_category: "worker"`; others default to `staff`.
  Only workers can be marked through project labour attendance.
- These are proposed workflows, not confirmed Teton Projects HR policy.
