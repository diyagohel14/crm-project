// routes/hrRoutes.js
//
// Teton HRMS - mounted at /api/hrms.
//
// Gate rules
//   * every route needs a valid login (requireAuth)
//   * "my ...", leave and payslip routes are self-service: the
//     handler checks hr_self:access (or acting on behalf with a manage permission),
//     so they only need the login
//   * everything else needs the named permission(s); where a list is scoped,
//     the handler additionally limits rows to the caller's reporting line unless
//     they hold hr_scope:all
//
// Permission names live in constants/hrPermissions.js.

import { Router } from "express";
import { requireAuth, requireAnyPermission as any } from "../middleware/authMiddleware.js";
import * as core from "../controllers/hr/hrCoreController.js";
import * as work from "../controllers/hr/hrWorkforceController.js";
import * as pay from "../controllers/hr/hrPayrollController.js";

const router = Router();
router.use(requireAuth);

// ---- self service (handlers enforce hr_self:access) ------------------------
router.get("/me", work.myProfile);
router.get("/me/attendance", work.myAttendance);
router.get("/me/leave", work.myLeave);
router.get("/me/payslips", pay.myPayslips);
router.get("/notifications", core.listNotifications);
router.put("/notifications/read", core.markNotificationsRead);

// ---- settings and configuration -------------------------------------------
router.get("/settings", any("hr_settings:view", "hr_config:manage"), core.getHrSettings);
router.put("/settings", any("hr_settings:update"), core.updateHrSettings);

router.get("/work-locations", any("hr_settings:view", "hr_config:manage", "hr_employee:view"), core.listLocations);
router.post("/work-locations", any("hr_config:manage"), core.createLocation);
router.put("/work-locations/:locationId", any("hr_config:manage"), core.updateLocation);
router.delete("/work-locations/:locationId", any("hr_config:manage"), core.deleteLocation);

router.get("/salary-components", any("hr_config:manage", "hr_salary:view"), core.listComponents);
router.post("/salary-components", any("hr_config:manage"), core.createComponent);
router.put("/salary-components/:componentId", any("hr_config:manage"), core.updateComponent);

router.get("/salary-structures", any("hr_config:manage", "hr_salary:view"), core.listStructures);
router.post("/salary-structures", any("hr_config:manage"), core.saveStructure);
router.put("/salary-structures/:structureId", any("hr_config:manage"), core.saveStructure);

router.get("/statutory-rules", any("hr_config:manage", "hr_payroll:view"), core.listRules);
router.post("/statutory-rules", any("hr_config:manage"), core.createRule);
router.put("/statutory-rules/:ruleId", any("hr_config:manage"), core.updateRule);

router.get("/leave-types", any("hr_config:manage", "hr_leave:view", "hr_self:access"), core.listLeaveTypes);
router.post("/leave-types", any("hr_config:manage"), core.createLeaveType);
router.put("/leave-types/:leaveTypeId", any("hr_config:manage"), core.updateLeaveType);

// ---- employees -------------------------------------------------------------
router.get("/employees", any("hr_employee:view"), core.listEmployeesHandler);
router.post("/employees", any("hr_employee:create"), core.createEmployeeHandler);
router.get("/employees/:employeeId", any("hr_employee:view", "hr_self:access"), core.getEmployeeHandler);
router.put("/employees/:employeeId", any("hr_employee:update"), core.updateEmployeeHandler);
router.delete("/employees/:employeeId", any("hr_employee:delete"), core.deleteEmployeeHandler);

router.get("/employees/:employeeId/salary", any("hr_salary:view"), core.listSalary);
router.post("/employees/:employeeId/salary", any("hr_salary:update"), core.addSalary);

router.get("/employees/:employeeId/documents", any("hr_document:view"), core.listDocuments);
router.post("/employees/:employeeId/documents", any("hr_document:manage"), core.addDocument);
router.put("/documents/:documentId/verify", any("hr_document:manage"), core.verifyDocument);
router.delete("/documents/:documentId", any("hr_document:manage"), core.deleteDocument);

router.get("/tasks", any("hr_task:view"), core.listTasks);
router.post("/tasks", any("hr_task:manage"), core.createTask);
router.put("/tasks/:taskId", any("hr_task:manage"), core.updateTask);

router.get("/assignments", any("hr_assignment:view"), core.listAssignments);
router.post("/assignments", any("hr_assignment:manage"), core.createAssignment);
router.put("/assignments/:assignmentId/close", any("hr_assignment:manage"), core.closeAssignment);

// ---- attendance ------------------------------------------------------------
router.get("/attendance", any("hr_attendance:view"), work.listAttendance);
router.get("/attendance/summary", any("hr_attendance:view"), work.attendanceSummary);
router.post("/attendance/reprocess", any("hr_attendance:manage"), work.reprocessAttendance);
router.put("/attendance/mark", any("hr_attendance:manage"), work.markAttendance);
router.delete("/attendance/mark", any("hr_attendance:manage"), work.clearAttendanceMark);

router.get("/overtime", any("hr_overtime:view", "hr_overtime:approve"), work.listOvertime);
router.put("/overtime/:overtimeId/review", any("hr_overtime:approve"), work.reviewOvertimeHandler);

// ---- leave -----------------------------------------------------------------
router.get("/leave-requests", any("hr_leave:view", "hr_leave:approve"), work.listLeaveRequests);
router.post("/leave-requests", work.applyLeaveHandler); // self, or on behalf with hr_leave:manage
router.put("/leave-requests/:leaveId/decision", any("hr_leave:approve"), work.decideLeaveHandler);
router.put("/leave-requests/:leaveId/cancel", work.cancelLeaveHandler); // own, or hr_leave:manage

router.get("/leave-balances", any("hr_leave:view"), work.listLeaveBalances);
router.get("/leave-balances/:employeeId/ledger", any("hr_leave:view"), work.leaveLedger);
router.post("/leave-balances/adjust", any("hr_leave:manage"), work.adjustLeaveBalance);

// ---- project labour --------------------------------------------------------
router.get("/projects/:projectId/labour-attendance", any("hr_attendance:view"), work.projectLabourAttendance);
router.post("/projects/:projectId/labour-attendance", any("hr_attendance:manage"), work.markProjectLabourAttendance);
router.get("/timesheets", any("hr_timesheet:view"), work.listTimesheets);
router.get("/projects/:projectId/labour-cost", any("hr_timesheet:view"), work.projectLabourCost);
router.put("/timesheets/:timesheetId/review", any("hr_timesheet:approve"), work.reviewTimesheet);

// ---- payroll ---------------------------------------------------------------
router.get("/payroll", any("hr_payroll:view"), pay.listPayrollRuns);
router.post("/payroll", any("hr_payroll:generate"), pay.generatePayrollHandler);
router.get("/payroll/:payrollId", any("hr_payroll:view"), pay.getPayrollRun);
router.put("/payroll/:payrollId/approve", any("hr_payroll:approve"), pay.approvePayrollHandler);
router.put("/payroll/:payrollId/cancel", any("hr_payroll:approve"), pay.cancelPayrollHandler);
router.get("/payroll/:payrollId/bank-advice", any("hr_payroll:pay"), pay.bankAdvice);
router.post("/payroll/:payrollId/pay-all", any("hr_payroll:pay"), pay.payAllHandler);

// payslip: the owner may read their own; the handler enforces hr_payroll:view for anyone else
router.get("/payslips/:itemId", pay.getPayslip);
router.get("/payslips/:itemId/pdf", pay.getPayslipPdf);
router.post("/payslips/:itemId/payments", any("hr_payroll:pay"), pay.recordPaymentHandler);
router.post("/payments/:paymentId/reverse", any("hr_payroll:pay"), pay.reversePaymentHandler);

router.get("/payroll-adjustments", any("hr_payroll:view", "hr_payroll:adjust"), pay.listAdjustments);
router.post("/payroll-adjustments", any("hr_payroll:adjust"), pay.createAdjustment);
router.put("/payroll-adjustments/:adjustmentId/cancel", any("hr_payroll:adjust"), pay.cancelAdjustment);

router.get("/loans", any("hr_loan:view"), pay.listLoans);
router.post("/loans", any("hr_loan:manage"), pay.createLoan);
router.put("/loans/:loanId/cancel", any("hr_loan:manage"), pay.cancelLoan);

// ---- exits and final settlement -------------------------------------------
router.get("/exits", any("hr_exit:view"), pay.listExits);
router.post("/exits", pay.createExit); // own resignation, or on behalf with hr_exit:manage
router.put("/exits/:exitId/review", any("hr_exit:approve"), pay.reviewExitHandler);
router.post("/exits/:exitId/settlement/recompute", any("hr_exit:manage"), pay.recomputeSettlementHandler);
router.post("/exits/:exitId/settlement/finalize", any("hr_exit:approve"), pay.finalizeSettlementHandler);
router.put("/exits/:exitId/cancel", any("hr_exit:manage"), pay.cancelExitHandler);

// ---- insight and automation ------------------------------------------------
router.get("/analytics", any("hr_analytics:view"), core.getAnalytics);
router.get("/automation/runs", any("hr_automation:view"), core.listAutomationRuns);
router.post("/automation/run", any("hr_automation:run"), core.runAutomationNow);

export default router;
