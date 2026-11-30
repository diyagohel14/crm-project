-- MIGRATION 007: remove the legacy HRMS module (tables prefixed hrms_*) from an
-- EXISTING tenant database. New tenants never get these tables.
--
-- DESTRUCTIVE: all legacy employee, attendance, leave, payroll, timesheet,
-- training and appraisal rows are deleted. Back up the tenant database first and
-- export anything you still need. To make the guard below pass, run with:
--
--     PGOPTIONS="-c hr.confirm_drop_legacy=yes" psql -d <tenant_db> -f 007_drop_legacy_hrms.sql
--
-- Run 008_hrms_v2.sql straight afterwards. Deploy the new application code first:
-- costingService now reads hr_timesheets instead of hrms_project_timesheets.

DO $$
DECLARE
    t TEXT;
    n BIGINT;
    total BIGINT := 0;
BEGIN
    FOREACH t IN ARRAY ARRAY[
        'hrms_employees', 'hrms_attendance', 'hrms_leave_requests', 'hrms_payroll_runs',
        'hrms_payroll_items', 'hrms_project_timesheets', 'hrms_employee_exits',
        'hrms_training_courses', 'hrms_appraisals'
    ] LOOP
        IF to_regclass(t) IS NOT NULL THEN
            EXECUTE format('SELECT count(*) FROM %I', t) INTO n;
            total := total + n;
        END IF;
    END LOOP;

    IF total > 0 AND COALESCE(current_setting('hr.confirm_drop_legacy', true), '') <> 'yes' THEN
        RAISE EXCEPTION
            'Legacy HRMS tables contain % rows. Back up first, then re-run with PGOPTIONS="-c hr.confirm_drop_legacy=yes".', total;
    END IF;
END $$;

DROP TABLE IF EXISTS hrms_training_participants CASCADE;
DROP TABLE IF EXISTS hrms_training_courses CASCADE;
DROP TABLE IF EXISTS hrms_appraisals CASCADE;
DROP TABLE IF EXISTS hrms_employee_exits CASCADE;
DROP TABLE IF EXISTS hrms_project_timesheets CASCADE;
DROP TABLE IF EXISTS hrms_project_assignments CASCADE;
DROP TABLE IF EXISTS hrms_payroll_payments CASCADE;
DROP TABLE IF EXISTS hrms_attendance_corrections CASCADE;
DROP TABLE IF EXISTS hrms_payroll_item_deductions CASCADE;
DROP TABLE IF EXISTS hrms_payroll_items CASCADE;
DROP TABLE IF EXISTS hrms_payroll_runs CASCADE;
DROP TABLE IF EXISTS hrms_overtime_requests CASCADE;
DROP TABLE IF EXISTS hrms_shift_rosters CASCADE;
DROP TABLE IF EXISTS hrms_leave_balances CASCADE;
DROP TABLE IF EXISTS hrms_leave_requests CASCADE;
DROP TABLE IF EXISTS hrms_employee_documents CASCADE;
DROP TABLE IF EXISTS hrms_onboarding_tasks CASCADE;
DROP TABLE IF EXISTS hrms_deduction_rules CASCADE;
DROP TABLE IF EXISTS hrms_attendance CASCADE;
DROP TABLE IF EXISTS hrms_employees CASCADE;

DROP FUNCTION IF EXISTS protect_locked_hrms_payroll_item() CASCADE;
DROP FUNCTION IF EXISTS protect_locked_hrms_payroll_deduction() CASCADE;
DROP FUNCTION IF EXISTS protect_locked_hrms_payroll_run() CASCADE;

-- Legacy permission rows (hrms_*:*) and every grant that points at them.
DELETE FROM user_permissions WHERE permission_id IN (SELECT permission_id FROM permissions WHERE permission_name LIKE 'hrms\_%');
DELETE FROM role_permissions WHERE permission_id IN (SELECT permission_id FROM permissions WHERE permission_name LIKE 'hrms\_%');
DELETE FROM permissions WHERE permission_name LIKE 'hrms\_%';

-- Approved legacy timesheets were part of project labour actuals. They are gone,
-- so rebuild the labour figure from the manpower log alone; the new module
-- re-adds labour cost as hr_timesheets are generated.
UPDATE tbl_project_costs c
   SET actual_amount = COALESCE((
           SELECT SUM(m.total_cost) FROM tbl_project_manpower_log m
            WHERE m.project_id = c.project_id AND m.company_id = c.company_id AND m.is_deleted = FALSE), 0),
       updated_at = CURRENT_TIMESTAMP
 WHERE c.category = 'labour';

UPDATE tbl_project p
   SET actual_cost = COALESCE((
           SELECT SUM(c.actual_amount) FROM tbl_project_costs c
            WHERE c.project_id = p.project_id AND c.company_id = p.company_id AND c.is_deleted = FALSE), 0),
       updated_at = CURRENT_TIMESTAMP
 WHERE EXISTS (SELECT 1 FROM tbl_project_costs l
                WHERE l.project_id = p.project_id AND l.company_id = p.company_id AND l.category = 'labour');

-- Legacy permission rows (hrms_employee:view, hrms_payroll:approve, ...) belong to the removed module.
-- The new module uses hr_* permission names, which are created and granted by ensureHrModule().
DELETE FROM role_permissions WHERE permission_id IN (SELECT permission_id FROM permissions WHERE permission_name LIKE 'hrms\_%');
DELETE FROM user_permissions WHERE permission_id IN (SELECT permission_id FROM permissions WHERE permission_name LIKE 'hrms\_%');
DELETE FROM permissions WHERE permission_name LIKE 'hrms\_%';
