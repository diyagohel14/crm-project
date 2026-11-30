// constants/hrPermissions.js
//
// Single list of HRMS permissions. defaultPermissions.js spreads it into the
// permissions every new company gets, and hrSetupService.ensureHrModule()
// uses it to top up existing companies (and grant them to Super Admin).

const HR = "HRMS";
const p = (permissionName) => ({ permissionName, moduleName: HR });

export const HR_PERMISSIONS = [
  // configuration
  p("hr_settings:view"), p("hr_settings:update"),
  p("hr_config:manage"),               // salary components/structures, statutory rules, leave types, work locations

  // people
  p("hr_employee:view"), p("hr_employee:create"), p("hr_employee:update"), p("hr_employee:delete"),
  p("hr_employee:private:view"), p("hr_employee:private:update"),   // bank, PAN, Aadhaar, UAN, ESIC
  p("hr_salary:view"), p("hr_salary:update"),
  p("hr_document:view"), p("hr_document:manage"),
  p("hr_task:view"), p("hr_task:manage"),

  // attendance
  p("hr_attendance:view"), p("hr_attendance:manage"),               // manage = manual punches, overrides, reprocess
  p("hr_attendance:regularize:approve"),
  p("hr_overtime:view"), p("hr_overtime:approve"),

  // leave
  p("hr_leave:view"), p("hr_leave:approve"), p("hr_leave:manage"),  // manage = balance adjustments, apply on behalf

  // project labour
  p("hr_assignment:view"), p("hr_assignment:manage"),
  p("hr_timesheet:view"), p("hr_timesheet:manage"), p("hr_timesheet:approve"),

  // payroll
  p("hr_payroll:view"), p("hr_payroll:generate"), p("hr_payroll:approve"), p("hr_payroll:pay"),
  p("hr_payroll:adjust"),
  p("hr_loan:view"), p("hr_loan:manage"),

  // lifecycle
  p("hr_exit:view"), p("hr_exit:manage"), p("hr_exit:approve"),

  // insight + automation
  p("hr_analytics:view"),
  p("hr_automation:view"), p("hr_automation:run"),

  // visibility scope and self service
  p("hr_scope:all"),                   // without it, a user only sees themselves and their reporting line
  p("hr_self:access"),                 // my profile, punch, my leave, my payslips
];
