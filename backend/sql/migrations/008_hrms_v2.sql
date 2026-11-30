-- =====================================================================
-- MIGRATION 008: HRMS v2 (hr_* tables) - the automated HR module
--
-- This file is the ONLY definition of the HRMS tables. New tenants get it
-- from companyProvisioningService right after 02_company_db_schema.sql;
-- existing tenants get it from scripts/hrmsMigrate.js (or psql -f).
--
--     psql -h <host> -U <user> -d <company_db> -f 008_hrms_v2.sql
--
-- Safe to re-run: every statement is IF NOT EXISTS. One transaction.
--
-- Permissions, default leave types, salary components, statutory rules and
-- the settings row are NOT seeded here; services/hr/hrSetupService.js
-- (ensureHrModule) does that for every tenant on boot / provisioning, so
-- the lists live in exactly one place (constants/hrPermissions.js and
-- services/hr/hrDefaults.js).
--
-- Existing tenants that still have the legacy hrms_* tables: run
-- 007_drop_legacy_hrms.sql first.
-- =====================================================================

BEGIN;

-- ---------------------------------------------------------------------
-- 1. SETTINGS: one row per company. Every automation reads from here.
-- ---------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS hr_settings (
    company_id                      INTEGER PRIMARY KEY,
    timezone                        VARCHAR(60)  NOT NULL DEFAULT 'Asia/Kolkata',
    -- calendar -------------------------------------------------------
    weekly_off_days                 SMALLINT[]   NOT NULL DEFAULT '{0}',          -- 0=Sun .. 6=Sat
    alternate_saturday_off_weeks    SMALLINT[]   NOT NULL DEFAULT '{}',           -- e.g. {2,4} = 2nd & 4th Saturday off
    day_boundary_time               TIME         NOT NULL DEFAULT '00:00',        -- punches before this belong to the previous day
    -- attendance rules -----------------------------------------------
    standard_daily_hours            NUMERIC(4,2) NOT NULL DEFAULT 8,
    full_day_min_hours              NUMERIC(4,2) NOT NULL DEFAULT 7,
    half_day_min_hours              NUMERIC(4,2) NOT NULL DEFAULT 4,
    unpaid_break_minutes            INTEGER      NOT NULL DEFAULT 60,             -- deducted from the in..out span when the span is >= 5h
    default_shift_start             TIME         NOT NULL DEFAULT '09:00',
    default_shift_end               TIME         NOT NULL DEFAULT '18:00',
    late_grace_minutes              INTEGER      NOT NULL DEFAULT 15,
    late_marks_per_half_day         INTEGER      NOT NULL DEFAULT 0,              -- 0 = never convert late marks into LOP
    missed_punch_policy             VARCHAR(10)  NOT NULL DEFAULT 'half_day'
                                    CHECK (missed_punch_policy IN ('present', 'half_day', 'absent')),
    min_punch_gap_minutes           INTEGER      NOT NULL DEFAULT 5,
    geofence_enforcement            VARCHAR(10)  NOT NULL DEFAULT 'off'
                                    CHECK (geofence_enforcement IN ('off', 'flag', 'block')),
    -- overtime ---------------------------------------------------------
    ot_enabled                      BOOLEAN      NOT NULL DEFAULT TRUE,
    ot_threshold_minutes            INTEGER      NOT NULL DEFAULT 30,
    ot_round_minutes                SMALLINT     NOT NULL DEFAULT 15,
    ot_multiplier                   NUMERIC(4,2) NOT NULL DEFAULT 2.00,
    ot_max_hours_per_day            NUMERIC(4,2) NOT NULL DEFAULT 4,
    ot_auto_approve                 BOOLEAN      NOT NULL DEFAULT TRUE,
    offday_work_policy              VARCHAR(10)  NOT NULL DEFAULT 'overtime'
                                    CHECK (offday_work_policy IN ('overtime', 'comp_off', 'none')),
    -- leave --------------------------------------------------------------
    leave_year_start_month          SMALLINT     NOT NULL DEFAULT 1 CHECK (leave_year_start_month BETWEEN 1 AND 12),
    leave_auto_approve_max_days     NUMERIC(4,1) NOT NULL DEFAULT 0,              -- 0 = every leave needs a human
    leave_backdate_days             INTEGER      NOT NULL DEFAULT 30,
    approval_escalation_hours       INTEGER      NOT NULL DEFAULT 48,
    -- people lifecycle ------------------------------------------------------
    probation_months                INTEGER      NOT NULL DEFAULT 6,
    default_notice_days             INTEGER      NOT NULL DEFAULT 30,
    gratuity_enabled                BOOLEAN      NOT NULL DEFAULT TRUE,
    gratuity_min_years              NUMERIC(4,1) NOT NULL DEFAULT 5,
    gratuity_cap                    NUMERIC(14,2) NOT NULL DEFAULT 2000000,
    recover_notice_shortfall        BOOLEAN      NOT NULL DEFAULT TRUE,
    document_expiry_alert_days      INTEGER[]    NOT NULL DEFAULT '{30,15,7}',
    -- payroll -------------------------------------------------------------
    payroll_auto_generate           BOOLEAN      NOT NULL DEFAULT TRUE,
    payroll_generate_day            SMALLINT     NOT NULL DEFAULT 1 CHECK (payroll_generate_day BETWEEN 1 AND 28),
    payroll_days_basis              VARCHAR(10)  NOT NULL DEFAULT 'calendar'
                                    CHECK (payroll_days_basis IN ('calendar', 'working', 'fixed')),
    payroll_fixed_days              SMALLINT     NOT NULL DEFAULT 30,
    payroll_enforce_maker_checker   BOOLEAN      NOT NULL DEFAULT TRUE,
    -- project labour costing ----------------------------------------------
    costing_days_per_month          NUMERIC(4,1) NOT NULL DEFAULT 26,             -- gross / this / daily hours = hourly cost rate
    labour_cost_burden_percent      NUMERIC(5,2) NOT NULL DEFAULT 0,              -- employer on-cost added to project labour cost
    timesheet_auto_post             BOOLEAN      NOT NULL DEFAULT TRUE,
    timesheet_auto_approve          BOOLEAN      NOT NULL DEFAULT TRUE,
    -- automation ---------------------------------------------------------------
    automation_enabled              BOOLEAN      NOT NULL DEFAULT TRUE,
    daily_job_time                  TIME         NOT NULL DEFAULT '01:00',
    attendance_recompute_days       SMALLINT     NOT NULL DEFAULT 3,
    updated_by                      INTEGER REFERENCES users(user_id),
    created_at                      TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    updated_at                      TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);

-- ---------------------------------------------------------------------
-- 2. WORK LOCATIONS (offices and project sites; geofence centres)
-- ---------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS hr_work_locations (
    location_id     SERIAL PRIMARY KEY,
    company_id      INTEGER NOT NULL,
    location_name   VARCHAR(150) NOT NULL,
    location_type   VARCHAR(15) NOT NULL DEFAULT 'office' CHECK (location_type IN ('office', 'site', 'warehouse', 'other')),
    branch_id       INTEGER REFERENCES branch_mst(branch_id),
    project_id      INTEGER REFERENCES tbl_project(project_id),
    site_id         INTEGER REFERENCES tbl_project_sites(site_id),
    address         VARCHAR(255),
    latitude        NUMERIC(9,6) CHECK (latitude  BETWEEN -90  AND 90),
    longitude       NUMERIC(9,6) CHECK (longitude BETWEEN -180 AND 180),
    radius_meters   INTEGER NOT NULL DEFAULT 200 CHECK (radius_meters > 0),
    is_active       BOOLEAN NOT NULL DEFAULT TRUE,
    is_deleted      BOOLEAN NOT NULL DEFAULT FALSE,
    created_by      INTEGER REFERENCES users(user_id),
    created_at      TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    updated_at      TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_hr_work_locations_name
    ON hr_work_locations (company_id, LOWER(location_name)) WHERE is_deleted = FALSE;

-- ---------------------------------------------------------------------
-- 3. EMPLOYEES
--    Departments, designations, branches, shifts and holidays are the
--    existing masters (departments, designations, branch_mst, shift_master,
--    holiday_master); they are not duplicated here.
-- ---------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS hr_employees (
    employee_id            SERIAL PRIMARY KEY,
    company_id             INTEGER NOT NULL,
    employee_code          VARCHAR(30) NOT NULL,                  -- from document_series (EMP/00001)
    user_id                INTEGER REFERENCES users(user_id),     -- ERP login, optional
    first_name             VARCHAR(100) NOT NULL,
    last_name              VARCHAR(100),
    email                  VARCHAR(150),
    phone                  VARCHAR(20) NOT NULL,
    gender                 VARCHAR(10) CHECK (gender IN ('male', 'female', 'other')),
    date_of_birth          DATE,
    marital_status         VARCHAR(15),
    blood_group            VARCHAR(5),
    father_name            VARCHAR(100),
    employee_category      VARCHAR(15) NOT NULL DEFAULT 'staff' CHECK (employee_category IN ('management', 'staff', 'worker')),
    employment_type        VARCHAR(15) NOT NULL DEFAULT 'permanent'
                           CHECK (employment_type IN ('permanent', 'probation', 'contract', 'apprentice', 'consultant', 'daily_wage')),
    joining_date           DATE NOT NULL,
    probation_end_date     DATE,
    confirmation_date      DATE,
    contract_end_date      DATE,
    notice_period_days     INTEGER CHECK (notice_period_days IS NULL OR notice_period_days >= 0),
    status                 VARCHAR(12) NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'on_notice', 'exited')),
    exit_date              DATE,
    department_id          INTEGER REFERENCES departments(department_id),
    designation_id         INTEGER REFERENCES designations(designation_id),
    branch_id              INTEGER REFERENCES branch_mst(branch_id),
    shift_id               INTEGER REFERENCES shift_master(shift_id),
    work_location_id       INTEGER REFERENCES hr_work_locations(location_id),
    trade_id               INTEGER REFERENCES labour_trade_mst(trade_id),
    reporting_manager_id   INTEGER REFERENCES hr_employees(employee_id),
    address_line1          VARCHAR(255),
    address_line2          VARCHAR(255),
    city_id                INTEGER REFERENCES city_mst(city_id),
    state_id               INTEGER REFERENCES state_mst(state_id),
    country_id             INTEGER REFERENCES country_mst(country_id),
    pincode                VARCHAR(10),
    emergency_contact_name     VARCHAR(100),
    emergency_contact_phone    VARCHAR(20),
    emergency_contact_relation VARCHAR(50),
    -- private fields (need hr_employee:private:view / :update)
    bank_name              VARCHAR(100),
    bank_account_enc       TEXT,                                  -- AES-GCM via utils/crypto.js
    ifsc_code              VARCHAR(20),
    pan_no                 VARCHAR(20),
    aadhaar_enc            TEXT,                                  -- AES-GCM via utils/crypto.js
    uan_no                 VARCHAR(20),
    esic_no                VARCHAR(20),
    pf_applicable          BOOLEAN NOT NULL DEFAULT TRUE,
    esi_applicable         BOOLEAN NOT NULL DEFAULT TRUE,
    pt_applicable          BOOLEAN NOT NULL DEFAULT TRUE,
    is_deleted             BOOLEAN NOT NULL DEFAULT FALSE,
    created_by             INTEGER REFERENCES users(user_id),
    created_at             TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    updated_at             TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    CHECK (exit_date IS NULL OR exit_date >= joining_date),
    UNIQUE (company_id, employee_code)
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_hr_employees_user
    ON hr_employees (company_id, user_id) WHERE user_id IS NOT NULL AND is_deleted = FALSE;
CREATE INDEX IF NOT EXISTS idx_hr_employees_status ON hr_employees (company_id, status) WHERE is_deleted = FALSE;
CREATE INDEX IF NOT EXISTS idx_hr_employees_manager ON hr_employees (reporting_manager_id);
CREATE INDEX IF NOT EXISTS idx_hr_employees_department ON hr_employees (company_id, department_id);

-- ---------------------------------------------------------------------
-- 4. SALARY: components -> structures -> per-employee revisions
-- ---------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS hr_salary_components (
    component_id          SERIAL PRIMARY KEY,
    company_id            INTEGER NOT NULL,
    code                  VARCHAR(30) NOT NULL,
    name                  VARCHAR(100) NOT NULL,
    component_type        VARCHAR(10) NOT NULL CHECK (component_type IN ('earning', 'deduction')),
    is_basic              BOOLEAN NOT NULL DEFAULT FALSE,
    include_in_pf_wage    BOOLEAN NOT NULL DEFAULT FALSE,
    include_in_esi_wage   BOOLEAN NOT NULL DEFAULT TRUE,
    is_taxable            BOOLEAN NOT NULL DEFAULT TRUE,
    sort_order            INTEGER NOT NULL DEFAULT 100,
    is_active             BOOLEAN NOT NULL DEFAULT TRUE,
    created_at            TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    updated_at            TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    UNIQUE (company_id, code)
);

CREATE TABLE IF NOT EXISTS hr_salary_structures (
    structure_id   SERIAL PRIMARY KEY,
    company_id     INTEGER NOT NULL,
    name           VARCHAR(100) NOT NULL,
    description    VARCHAR(255),
    is_default     BOOLEAN NOT NULL DEFAULT FALSE,
    is_active      BOOLEAN NOT NULL DEFAULT TRUE,
    created_at     TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    updated_at     TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    UNIQUE (company_id, name)
);

CREATE TABLE IF NOT EXISTS hr_salary_structure_lines (
    line_id        SERIAL PRIMARY KEY,
    structure_id   INTEGER NOT NULL REFERENCES hr_salary_structures(structure_id) ON DELETE CASCADE,
    component_id   INTEGER NOT NULL REFERENCES hr_salary_components(component_id),
    calc_type      VARCHAR(20) NOT NULL CHECK (calc_type IN ('fixed', 'percent_of_gross', 'percent_of_basic', 'balance')),
    value          NUMERIC(14,4) NOT NULL DEFAULT 0 CHECK (value >= 0),
    company_id     INTEGER NOT NULL,
    UNIQUE (structure_id, component_id)
);

CREATE TABLE IF NOT EXISTS hr_employee_salary (
    salary_id        SERIAL PRIMARY KEY,
    company_id       INTEGER NOT NULL,
    employee_id      INTEGER NOT NULL REFERENCES hr_employees(employee_id),
    effective_from   DATE NOT NULL,
    pay_basis        VARCHAR(10) NOT NULL DEFAULT 'monthly' CHECK (pay_basis IN ('monthly', 'daily', 'hourly')),
    gross_monthly    NUMERIC(14,2) NOT NULL DEFAULT 0 CHECK (gross_monthly >= 0),
    daily_rate       NUMERIC(14,2) NOT NULL DEFAULT 0 CHECK (daily_rate >= 0),
    hourly_rate      NUMERIC(14,2) NOT NULL DEFAULT 0 CHECK (hourly_rate >= 0),
    structure_id     INTEGER REFERENCES hr_salary_structures(structure_id),
    monthly_tds      NUMERIC(14,2) NOT NULL DEFAULT 0 CHECK (monthly_tds >= 0),
    reason           VARCHAR(255),
    created_by       INTEGER REFERENCES users(user_id),
    created_at       TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    UNIQUE (company_id, employee_id, effective_from),
    CHECK (
        (pay_basis = 'monthly' AND gross_monthly > 0)
        OR (pay_basis = 'daily'   AND daily_rate  > 0)
        OR (pay_basis = 'hourly'  AND hourly_rate > 0)
    )
);
CREATE INDEX IF NOT EXISTS idx_hr_employee_salary_lookup ON hr_employee_salary (employee_id, effective_from DESC);

-- ---------------------------------------------------------------------
-- 5. STATUTORY RULES (PF / ESI / PT ...): data, not code
-- ---------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS hr_statutory_rules (
    rule_id                 SERIAL PRIMARY KEY,
    company_id              INTEGER NOT NULL,
    code                    VARCHAR(30) NOT NULL,
    name                    VARCHAR(100) NOT NULL,
    party                   VARCHAR(10) NOT NULL CHECK (party IN ('employee', 'employer')),
    base                    VARCHAR(15) NOT NULL CHECK (base IN ('pf_wage', 'esi_wage', 'gross_earned', 'basic_earned')),
    method                  VARCHAR(10) NOT NULL CHECK (method IN ('percent', 'fixed', 'slab')),
    rate                    NUMERIC(10,4) NOT NULL DEFAULT 0 CHECK (rate >= 0),     -- percent, or fixed amount
    base_cap                NUMERIC(14,2),                                            -- the base is capped at this before applying rate
    eligibility_max_gross   NUMERIC(14,2),                                            -- rule applies only while contractual gross <= this
    applies_flag            VARCHAR(20) CHECK (applies_flag IN ('pf_applicable', 'esi_applicable', 'pt_applicable')),
    slabs                   JSONB NOT NULL DEFAULT '[]'::jsonb,                       -- [{"from":0,"to":15000,"amount":0}, ...] (to = null: open ended)
    rounding                VARCHAR(8) NOT NULL DEFAULT 'nearest' CHECK (rounding IN ('nearest', 'ceil', 'floor', 'none')),
    is_active               BOOLEAN NOT NULL DEFAULT TRUE,
    sort_order              INTEGER NOT NULL DEFAULT 100,
    created_at              TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    updated_at              TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    UNIQUE (company_id, code),
    CHECK (method <> 'percent' OR rate <= 100)
);

-- ---------------------------------------------------------------------
-- 6. LEAVE
-- ---------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS hr_leave_types (
    leave_type_id         SERIAL PRIMARY KEY,
    company_id            INTEGER NOT NULL,
    code                  VARCHAR(20) NOT NULL,
    name                  VARCHAR(100) NOT NULL,
    is_paid               BOOLEAN NOT NULL DEFAULT TRUE,
    tracks_balance        BOOLEAN NOT NULL DEFAULT TRUE,
    annual_quota          NUMERIC(6,2) NOT NULL DEFAULT 0 CHECK (annual_quota >= 0),
    accrual_method        VARCHAR(10) NOT NULL DEFAULT 'monthly' CHECK (accrual_method IN ('none', 'annual', 'monthly')),
    prorate_first_year    BOOLEAN NOT NULL DEFAULT TRUE,
    min_service_days      INTEGER NOT NULL DEFAULT 0 CHECK (min_service_days >= 0),
    carry_forward         BOOLEAN NOT NULL DEFAULT FALSE,
    carry_forward_max     NUMERIC(6,2),                          -- NULL = unlimited when carry_forward
    max_balance           NUMERIC(6,2),                          -- NULL = no ceiling
    encashable            BOOLEAN NOT NULL DEFAULT FALSE,
    half_day_allowed      BOOLEAN NOT NULL DEFAULT TRUE,
    max_consecutive_days  NUMERIC(6,2),
    doc_required_after_days NUMERIC(6,2),
    count_weekoffs        BOOLEAN NOT NULL DEFAULT FALSE,        -- weekly offs/holidays inside the range count as leave
    allow_negative        BOOLEAN NOT NULL DEFAULT FALSE,
    gender_restriction    VARCHAR(10) CHECK (gender_restriction IN ('male', 'female')),
    is_comp_off           BOOLEAN NOT NULL DEFAULT FALSE,
    sort_order            INTEGER NOT NULL DEFAULT 100,
    is_active             BOOLEAN NOT NULL DEFAULT TRUE,
    created_at            TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    updated_at            TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    UNIQUE (company_id, code)
);

CREATE TABLE IF NOT EXISTS hr_leave_requests (
    leave_id          SERIAL PRIMARY KEY,
    company_id        INTEGER NOT NULL,
    employee_id       INTEGER NOT NULL REFERENCES hr_employees(employee_id),
    leave_type_id     INTEGER NOT NULL REFERENCES hr_leave_types(leave_type_id),
    start_date        DATE NOT NULL,
    end_date          DATE NOT NULL,
    is_half_day       BOOLEAN NOT NULL DEFAULT FALSE,
    half_day_part     VARCHAR(12) CHECK (half_day_part IN ('first_half', 'second_half')),
    total_days        NUMERIC(6,2) NOT NULL CHECK (total_days > 0),
    leave_year        INTEGER NOT NULL,
    reason            TEXT,
    attachment_key    VARCHAR(1024),
    status            VARCHAR(10) NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'rejected', 'cancelled')),
    auto_approved     BOOLEAN NOT NULL DEFAULT FALSE,
    applied_by        INTEGER REFERENCES users(user_id),
    decided_by        INTEGER REFERENCES users(user_id),
    decided_at        TIMESTAMP,
    decision_remarks  TEXT,
    escalated_at      TIMESTAMP,
    created_at        TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    updated_at        TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    CHECK (end_date >= start_date),
    CHECK (NOT is_half_day OR (start_date = end_date AND half_day_part IS NOT NULL))
);
CREATE INDEX IF NOT EXISTS idx_hr_leave_requests_emp ON hr_leave_requests (company_id, employee_id, start_date);
CREATE INDEX IF NOT EXISTS idx_hr_leave_requests_status ON hr_leave_requests (company_id, status);

CREATE TABLE IF NOT EXISTS hr_leave_ledger (
    ledger_id        BIGSERIAL PRIMARY KEY,
    company_id       INTEGER NOT NULL,
    employee_id      INTEGER NOT NULL REFERENCES hr_employees(employee_id),
    leave_type_id    INTEGER NOT NULL REFERENCES hr_leave_types(leave_type_id),
    leave_year       INTEGER NOT NULL,
    entry_type       VARCHAR(15) NOT NULL
                     CHECK (entry_type IN ('opening', 'accrual', 'carry_forward', 'comp_off', 'adjustment',
                                           'used', 'restored', 'lapse', 'encash')),
    days             NUMERIC(8,2) NOT NULL,                      -- signed effect on the available balance
    entry_key        VARCHAR(120),                               -- idempotency key: the same event never posts twice
    leave_id         INTEGER REFERENCES hr_leave_requests(leave_id),
    remarks          VARCHAR(255),
    created_by       INTEGER REFERENCES users(user_id),
    created_at       TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_hr_leave_ledger_key ON hr_leave_ledger (company_id, entry_key) WHERE entry_key IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_hr_leave_ledger_balance ON hr_leave_ledger (employee_id, leave_type_id, leave_year);

CREATE TABLE IF NOT EXISTS hr_leave_balances (
    balance_id       SERIAL PRIMARY KEY,
    company_id       INTEGER NOT NULL,
    employee_id      INTEGER NOT NULL REFERENCES hr_employees(employee_id),
    leave_type_id    INTEGER NOT NULL REFERENCES hr_leave_types(leave_type_id),
    leave_year       INTEGER NOT NULL,
    opening_days     NUMERIC(8,2) NOT NULL DEFAULT 0,            -- opening + carry forward
    accrued_days     NUMERIC(8,2) NOT NULL DEFAULT 0,            -- accrual + comp-off credit
    adjusted_days    NUMERIC(8,2) NOT NULL DEFAULT 0,
    used_days        NUMERIC(8,2) NOT NULL DEFAULT 0,
    lapsed_days      NUMERIC(8,2) NOT NULL DEFAULT 0,            -- lapse + encash
    available_days   NUMERIC(8,2) NOT NULL DEFAULT 0,
    updated_at       TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    UNIQUE (company_id, employee_id, leave_type_id, leave_year)
);

-- ---------------------------------------------------------------------
-- 7. ATTENDANCE: one manual daily row per employee
-- Legacy punch and regularization tables are not recreated; existing tenant
-- tables are left untouched by this idempotent migration.
-- ---------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS hr_attendance (
    attendance_id      BIGSERIAL PRIMARY KEY,
    company_id         INTEGER NOT NULL,
    employee_id        INTEGER NOT NULL REFERENCES hr_employees(employee_id),
    attendance_date    DATE NOT NULL,
    day_type           VARCHAR(12) NOT NULL DEFAULT 'working' CHECK (day_type IN ('working', 'weekly_off', 'holiday')),
    status             VARCHAR(12) NOT NULL CHECK (status IN ('present', 'half_day', 'absent', 'on_leave', 'weekly_off', 'holiday')),
    shift_id           INTEGER REFERENCES shift_master(shift_id),
    first_in           TIMESTAMPTZ,
    last_out           TIMESTAMPTZ,
    worked_minutes     INTEGER NOT NULL DEFAULT 0,
    late_minutes       INTEGER NOT NULL DEFAULT 0,
    early_out_minutes  INTEGER NOT NULL DEFAULT 0,
    overtime_minutes   INTEGER NOT NULL DEFAULT 0,
    is_late            BOOLEAN NOT NULL DEFAULT FALSE,
    is_missed_punch    BOOLEAN NOT NULL DEFAULT FALSE,
    present_fraction   NUMERIC(3,2) NOT NULL DEFAULT 0,
    leave_fraction     NUMERIC(3,2) NOT NULL DEFAULT 0,
    paid_fraction      NUMERIC(3,2) NOT NULL DEFAULT 0,
    leave_type_id      INTEGER REFERENCES hr_leave_types(leave_type_id),
    leave_id           INTEGER REFERENCES hr_leave_requests(leave_id),
    work_location_id   INTEGER REFERENCES hr_work_locations(location_id),
    project_id         INTEGER REFERENCES tbl_project(project_id),
    site_id            INTEGER REFERENCES tbl_project_sites(site_id),
    geofence_flag      BOOLEAN NOT NULL DEFAULT FALSE,
    source             VARCHAR(8) NOT NULL DEFAULT 'auto' CHECK (source IN ('auto', 'manual')),
    is_final           BOOLEAN NOT NULL DEFAULT FALSE,
    is_locked          BOOLEAN NOT NULL DEFAULT FALSE,
    payroll_id         INTEGER,
    remarks            VARCHAR(255),
    processed_at       TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    updated_by         INTEGER REFERENCES users(user_id),
    UNIQUE (company_id, employee_id, attendance_date),
    CHECK (paid_fraction BETWEEN 0 AND 1)
);
-- Tenants that applied an earlier 008 already have hr_attendance, so the CREATE
-- above is skipped. Add the manual / project columns before the indexes that use them.
ALTER TABLE hr_attendance ADD COLUMN IF NOT EXISTS project_id INTEGER REFERENCES tbl_project(project_id);
ALTER TABLE hr_attendance ADD COLUMN IF NOT EXISTS site_id    INTEGER REFERENCES tbl_project_sites(site_id);
ALTER TABLE hr_attendance ADD COLUMN IF NOT EXISTS source     VARCHAR(8) NOT NULL DEFAULT 'auto' CHECK (source IN ('auto', 'manual'));
ALTER TABLE hr_attendance ADD COLUMN IF NOT EXISTS remarks    VARCHAR(255);
ALTER TABLE hr_attendance ADD COLUMN IF NOT EXISTS updated_by INTEGER REFERENCES users(user_id);
CREATE INDEX IF NOT EXISTS idx_hr_attendance_date ON hr_attendance (company_id, attendance_date);
CREATE INDEX IF NOT EXISTS idx_hr_attendance_emp_date ON hr_attendance (employee_id, attendance_date);
CREATE INDEX IF NOT EXISTS idx_hr_attendance_project_site_date ON hr_attendance (company_id, project_id, site_id, attendance_date);

CREATE TABLE IF NOT EXISTS hr_overtime (
    overtime_id    SERIAL PRIMARY KEY,
    company_id     INTEGER NOT NULL,
    employee_id    INTEGER NOT NULL REFERENCES hr_employees(employee_id),
    work_date      DATE NOT NULL,
    minutes        INTEGER NOT NULL CHECK (minutes > 0),
    hours          NUMERIC(6,2) NOT NULL,
    multiplier     NUMERIC(4,2) NOT NULL DEFAULT 2,
    day_type       VARCHAR(12) NOT NULL DEFAULT 'working' CHECK (day_type IN ('working', 'weekly_off', 'holiday')),
    status         VARCHAR(10) NOT NULL DEFAULT 'approved' CHECK (status IN ('pending', 'approved', 'rejected')),
    source         VARCHAR(8) NOT NULL DEFAULT 'auto' CHECK (source IN ('auto', 'manual')),
    payroll_id     INTEGER,
    decided_by     INTEGER REFERENCES users(user_id),
    decided_at     TIMESTAMP,
    remarks        VARCHAR(255),
    created_at     TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    updated_at     TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    UNIQUE (company_id, employee_id, work_date)
);
CREATE INDEX IF NOT EXISTS idx_hr_overtime_status ON hr_overtime (company_id, status, work_date);

-- ---------------------------------------------------------------------
-- 8. PROJECT LABOUR: assignments -> auto timesheets -> project costing
-- ---------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS hr_project_assignments (
    assignment_id      SERIAL PRIMARY KEY,
    company_id         INTEGER NOT NULL,
    employee_id        INTEGER NOT NULL REFERENCES hr_employees(employee_id),
    project_id         INTEGER NOT NULL REFERENCES tbl_project(project_id),
    site_id            INTEGER REFERENCES tbl_project_sites(site_id),
    role_title         VARCHAR(100),
    start_date         DATE NOT NULL,
    end_date           DATE,
    allocation_percent NUMERIC(5,2) NOT NULL DEFAULT 100 CHECK (allocation_percent > 0 AND allocation_percent <= 100),
    is_active          BOOLEAN NOT NULL DEFAULT TRUE,
    created_by         INTEGER REFERENCES users(user_id),
    created_at         TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    updated_at         TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    CHECK (end_date IS NULL OR end_date >= start_date)
);
CREATE INDEX IF NOT EXISTS idx_hr_assignments_emp ON hr_project_assignments (company_id, employee_id, start_date);
CREATE INDEX IF NOT EXISTS idx_hr_assignments_project ON hr_project_assignments (company_id, project_id);

CREATE TABLE IF NOT EXISTS hr_timesheets (
    timesheet_id     BIGSERIAL PRIMARY KEY,
    company_id       INTEGER NOT NULL,
    employee_id      INTEGER NOT NULL REFERENCES hr_employees(employee_id),
    project_id       INTEGER NOT NULL REFERENCES tbl_project(project_id),
    site_id          INTEGER REFERENCES tbl_project_sites(site_id),
    work_date        DATE NOT NULL,
    regular_hours    NUMERIC(6,2) NOT NULL DEFAULT 0 CHECK (regular_hours >= 0),
    overtime_hours   NUMERIC(6,2) NOT NULL DEFAULT 0 CHECK (overtime_hours >= 0),
    rate_per_hour    NUMERIC(14,4) NOT NULL DEFAULT 0,
    ot_rate_per_hour NUMERIC(14,4) NOT NULL DEFAULT 0,
    total_cost       NUMERIC(14,2) NOT NULL DEFAULT 0,
    status           VARCHAR(10) NOT NULL DEFAULT 'approved' CHECK (status IN ('draft', 'approved', 'rejected')),
    source           VARCHAR(8) NOT NULL DEFAULT 'auto' CHECK (source IN ('auto', 'manual')),
    approved_by      INTEGER REFERENCES users(user_id),
    approved_at      TIMESTAMP,
    remarks          VARCHAR(255),
    created_by       INTEGER REFERENCES users(user_id),
    created_at       TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    updated_at       TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    UNIQUE (company_id, employee_id, project_id, work_date)
);
CREATE INDEX IF NOT EXISTS idx_hr_timesheets_project ON hr_timesheets (project_id, work_date);

-- ---------------------------------------------------------------------
-- 9. PAYROLL
-- ---------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS hr_payroll_runs (
    payroll_id         SERIAL PRIMARY KEY,
    company_id         INTEGER NOT NULL,
    period_year        INTEGER NOT NULL CHECK (period_year BETWEEN 2000 AND 2200),
    period_month       INTEGER NOT NULL CHECK (period_month BETWEEN 1 AND 12),
    period_start       DATE NOT NULL,
    period_end         DATE NOT NULL,
    status             VARCHAR(10) NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'approved', 'paid', 'cancelled')),
    generated_mode     VARCHAR(8) NOT NULL DEFAULT 'manual' CHECK (generated_mode IN ('auto', 'manual')),
    employee_count     INTEGER NOT NULL DEFAULT 0,
    total_gross        NUMERIC(16,2) NOT NULL DEFAULT 0,
    total_deductions   NUMERIC(16,2) NOT NULL DEFAULT 0,
    total_net          NUMERIC(16,2) NOT NULL DEFAULT 0,
    total_employer_cost NUMERIC(16,2) NOT NULL DEFAULT 0,
    exceptions         JSONB NOT NULL DEFAULT '[]'::jsonb,
    generated_by       INTEGER REFERENCES users(user_id),
    generated_at       TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    approved_by        INTEGER REFERENCES users(user_id),
    approved_at        TIMESTAMP,
    cancelled_by       INTEGER REFERENCES users(user_id),
    cancelled_at       TIMESTAMP,
    remarks            VARCHAR(255),
    created_at         TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    updated_at         TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_hr_payroll_period
    ON hr_payroll_runs (company_id, period_year, period_month) WHERE status <> 'cancelled';

CREATE TABLE IF NOT EXISTS hr_payroll_items (
    payroll_item_id    SERIAL PRIMARY KEY,
    company_id         INTEGER NOT NULL,
    payroll_id         INTEGER NOT NULL REFERENCES hr_payroll_runs(payroll_id) ON DELETE CASCADE,
    employee_id        INTEGER NOT NULL REFERENCES hr_employees(employee_id),
    salary_id          INTEGER REFERENCES hr_employee_salary(salary_id),
    pay_basis          VARCHAR(10) NOT NULL DEFAULT 'monthly',
    period_days        NUMERIC(5,2) NOT NULL DEFAULT 0,
    payable_days       NUMERIC(5,2) NOT NULL DEFAULT 0,
    lop_days           NUMERIC(5,2) NOT NULL DEFAULT 0,
    present_days       NUMERIC(5,2) NOT NULL DEFAULT 0,
    paid_leave_days    NUMERIC(5,2) NOT NULL DEFAULT 0,
    late_marks         INTEGER NOT NULL DEFAULT 0,
    overtime_hours     NUMERIC(6,2) NOT NULL DEFAULT 0,
    gross_earnings     NUMERIC(14,2) NOT NULL DEFAULT 0,
    total_deductions   NUMERIC(14,2) NOT NULL DEFAULT 0,
    employer_contributions NUMERIC(14,2) NOT NULL DEFAULT 0,
    net_pay            NUMERIC(14,2) NOT NULL DEFAULT 0,
    paid_amount        NUMERIC(14,2) NOT NULL DEFAULT 0,
    payment_status     VARCHAR(10) NOT NULL DEFAULT 'unpaid' CHECK (payment_status IN ('unpaid', 'partial', 'paid')),
    warnings           JSONB NOT NULL DEFAULT '[]'::jsonb,
    created_at         TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    UNIQUE (payroll_id, employee_id)
);
CREATE INDEX IF NOT EXISTS idx_hr_payroll_items_employee ON hr_payroll_items (company_id, employee_id);

CREATE TABLE IF NOT EXISTS hr_payroll_item_lines (
    line_id            BIGSERIAL PRIMARY KEY,
    company_id         INTEGER NOT NULL,
    payroll_item_id    INTEGER NOT NULL REFERENCES hr_payroll_items(payroll_item_id) ON DELETE CASCADE,
    line_type          VARCHAR(10) NOT NULL CHECK (line_type IN ('earning', 'deduction', 'employer')),
    code               VARCHAR(40) NOT NULL,
    name               VARCHAR(120) NOT NULL,
    source             VARCHAR(12) NOT NULL CHECK (source IN ('structure', 'overtime', 'adjustment', 'loan', 'statutory', 'tds', 'wages')),
    full_amount        NUMERIC(14,2),                                  -- before LOP proration (earnings from a structure)
    amount             NUMERIC(14,2) NOT NULL CHECK (amount >= 0),
    is_statutory       BOOLEAN NOT NULL DEFAULT FALSE,
    ref_id             INTEGER,                                        -- adjustment_id / loan_id
    sort_order         INTEGER NOT NULL DEFAULT 100
);
CREATE INDEX IF NOT EXISTS idx_hr_payroll_lines_item ON hr_payroll_item_lines (payroll_item_id);

CREATE TABLE IF NOT EXISTS hr_payroll_payments (
    payment_id         SERIAL PRIMARY KEY,
    company_id         INTEGER NOT NULL,
    payroll_item_id    INTEGER NOT NULL REFERENCES hr_payroll_items(payroll_item_id),
    amount             NUMERIC(14,2) NOT NULL CHECK (amount > 0),
    paid_on            DATE NOT NULL DEFAULT CURRENT_DATE,
    mode               VARCHAR(15) NOT NULL DEFAULT 'bank_transfer' CHECK (mode IN ('bank_transfer', 'cash', 'cheque', 'upi', 'other')),
    reference_no       VARCHAR(100),
    status             VARCHAR(10) NOT NULL DEFAULT 'paid' CHECK (status IN ('paid', 'reversed')),
    reversed_by        INTEGER REFERENCES users(user_id),
    reversed_at        TIMESTAMP,
    reversal_reason    VARCHAR(255),
    created_by         INTEGER REFERENCES users(user_id),
    created_at         TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_hr_payroll_payments_item ON hr_payroll_payments (payroll_item_id);

CREATE TABLE IF NOT EXISTS hr_payroll_adjustments (
    adjustment_id      SERIAL PRIMARY KEY,
    company_id         INTEGER NOT NULL,
    employee_id        INTEGER NOT NULL REFERENCES hr_employees(employee_id),
    period_year        INTEGER NOT NULL,
    period_month       INTEGER NOT NULL CHECK (period_month BETWEEN 1 AND 12),
    adjustment_type    VARCHAR(10) NOT NULL CHECK (adjustment_type IN ('earning', 'deduction')),
    code               VARCHAR(30) NOT NULL DEFAULT 'ADJ',
    label              VARCHAR(120) NOT NULL,
    amount             NUMERIC(14,2) NOT NULL CHECK (amount > 0),
    source             VARCHAR(12) NOT NULL DEFAULT 'manual' CHECK (source IN ('manual', 'exit', 'system')),
    status             VARCHAR(10) NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'applied', 'cancelled')),
    payroll_id         INTEGER REFERENCES hr_payroll_runs(payroll_id),
    created_by         INTEGER REFERENCES users(user_id),
    created_at         TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_hr_adjustments_period ON hr_payroll_adjustments (company_id, period_year, period_month, status);

CREATE TABLE IF NOT EXISTS hr_loans (
    loan_id            SERIAL PRIMARY KEY,
    company_id         INTEGER NOT NULL,
    employee_id        INTEGER NOT NULL REFERENCES hr_employees(employee_id),
    loan_type          VARCHAR(10) NOT NULL DEFAULT 'advance' CHECK (loan_type IN ('advance', 'loan')),
    principal          NUMERIC(14,2) NOT NULL CHECK (principal > 0),
    installment_amount NUMERIC(14,2) NOT NULL CHECK (installment_amount > 0),
    balance            NUMERIC(14,2) NOT NULL CHECK (balance >= 0),
    start_year         INTEGER NOT NULL,
    start_month        INTEGER NOT NULL CHECK (start_month BETWEEN 1 AND 12),
    status             VARCHAR(10) NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'closed', 'cancelled')),
    reason             VARCHAR(255),
    created_by         INTEGER REFERENCES users(user_id),
    created_at         TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    updated_at         TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_hr_loans_employee ON hr_loans (company_id, employee_id, status);

CREATE TABLE IF NOT EXISTS hr_loan_repayments (
    repayment_id       SERIAL PRIMARY KEY,
    company_id         INTEGER NOT NULL,
    loan_id            INTEGER NOT NULL REFERENCES hr_loans(loan_id),
    payroll_item_id    INTEGER NOT NULL REFERENCES hr_payroll_items(payroll_item_id),
    amount             NUMERIC(14,2) NOT NULL CHECK (amount > 0),
    created_at         TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    UNIQUE (loan_id, payroll_item_id)
);

-- ---------------------------------------------------------------------
-- 10. EXITS, DOCUMENTS, TASKS, NOTIFICATIONS, AUTOMATION LOG
-- ---------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS hr_exits (
    exit_id              SERIAL PRIMARY KEY,
    company_id           INTEGER NOT NULL,
    employee_id          INTEGER NOT NULL REFERENCES hr_employees(employee_id),
    exit_type            VARCHAR(20) NOT NULL DEFAULT 'resignation'
                         CHECK (exit_type IN ('resignation', 'termination', 'retirement', 'end_of_contract', 'absconding', 'other')),
    request_date         DATE NOT NULL DEFAULT CURRENT_DATE,
    notice_days          INTEGER NOT NULL DEFAULT 0,
    last_working_date    DATE NOT NULL,
    reason               TEXT,
    status               VARCHAR(10) NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'rejected', 'completed', 'cancelled')),
    settlement           JSONB,
    settlement_status    VARCHAR(10) NOT NULL DEFAULT 'none' CHECK (settlement_status IN ('none', 'computed', 'finalized')),
    requested_by         INTEGER REFERENCES users(user_id),
    reviewed_by          INTEGER REFERENCES users(user_id),
    reviewed_at          TIMESTAMP,
    review_remarks       TEXT,
    completed_at         TIMESTAMP,
    created_at           TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    updated_at           TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_hr_exits_open
    ON hr_exits (company_id, employee_id) WHERE status IN ('pending', 'approved');

CREATE TABLE IF NOT EXISTS hr_employee_documents (
    document_id      SERIAL PRIMARY KEY,
    company_id       INTEGER NOT NULL,
    employee_id      INTEGER NOT NULL REFERENCES hr_employees(employee_id),
    document_type    VARCHAR(80) NOT NULL,
    document_number  VARCHAR(80),
    file_name        VARCHAR(255) NOT NULL,
    storage_key      VARCHAR(1024) NOT NULL,
    issued_on        DATE,
    expires_on       DATE,
    is_verified      BOOLEAN NOT NULL DEFAULT FALSE,
    uploaded_by      INTEGER REFERENCES users(user_id),
    is_deleted       BOOLEAN NOT NULL DEFAULT FALSE,
    created_at       TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    updated_at       TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_hr_documents_employee ON hr_employee_documents (company_id, employee_id) WHERE is_deleted = FALSE;
CREATE INDEX IF NOT EXISTS idx_hr_documents_expiry ON hr_employee_documents (company_id, expires_on) WHERE is_deleted = FALSE;

CREATE TABLE IF NOT EXISTS hr_tasks (
    task_id          SERIAL PRIMARY KEY,
    company_id       INTEGER NOT NULL,
    employee_id      INTEGER NOT NULL REFERENCES hr_employees(employee_id),
    kind             VARCHAR(12) NOT NULL DEFAULT 'onboarding' CHECK (kind IN ('onboarding', 'offboarding', 'general')),
    title            VARCHAR(150) NOT NULL,
    description      TEXT,
    due_date         DATE,
    status           VARCHAR(10) NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'done', 'skipped')),
    assigned_to      INTEGER REFERENCES users(user_id),
    source           VARCHAR(8) NOT NULL DEFAULT 'auto' CHECK (source IN ('auto', 'manual')),
    task_key         VARCHAR(60),
    completed_by     INTEGER REFERENCES users(user_id),
    completed_at     TIMESTAMP,
    is_deleted       BOOLEAN NOT NULL DEFAULT FALSE,
    created_at       TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_hr_tasks_key ON hr_tasks (company_id, employee_id, kind, task_key) WHERE task_key IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_hr_tasks_status ON hr_tasks (company_id, status, due_date) WHERE is_deleted = FALSE;

CREATE TABLE IF NOT EXISTS hr_notifications (
    notification_id  BIGSERIAL PRIMARY KEY,
    company_id       INTEGER NOT NULL,
    user_id          INTEGER NOT NULL REFERENCES users(user_id),
    category         VARCHAR(30) NOT NULL,
    severity         VARCHAR(10) NOT NULL DEFAULT 'info' CHECK (severity IN ('info', 'warning', 'action')),
    title            VARCHAR(200) NOT NULL,
    body             TEXT,
    ref_type         VARCHAR(40),
    ref_id           INTEGER,
    dedupe_key       VARCHAR(160),
    is_read          BOOLEAN NOT NULL DEFAULT FALSE,
    read_at          TIMESTAMP,
    created_at       TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_hr_notifications_dedupe ON hr_notifications (company_id, user_id, dedupe_key) WHERE dedupe_key IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_hr_notifications_user ON hr_notifications (user_id, is_read, created_at DESC);

CREATE TABLE IF NOT EXISTS hr_automation_runs (
    run_id         BIGSERIAL PRIMARY KEY,
    company_id     INTEGER NOT NULL,
    job_name       VARCHAR(30) NOT NULL,
    run_date       DATE NOT NULL,
    status         VARCHAR(10) NOT NULL DEFAULT 'running' CHECK (status IN ('running', 'success', 'failed')),
    attempts       INTEGER NOT NULL DEFAULT 1,
    trigger        VARCHAR(10) NOT NULL DEFAULT 'schedule' CHECK (trigger IN ('schedule', 'manual')),
    summary        JSONB,
    error          TEXT,
    started_at     TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    finished_at    TIMESTAMP,
    UNIQUE (company_id, job_name, run_date)
);

COMMIT;
