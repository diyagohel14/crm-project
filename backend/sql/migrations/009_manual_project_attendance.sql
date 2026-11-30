-- 009: manual project attendance + sales order / quotation integrity.
-- Idempotent. Safe on new tenants and on tenants that applied an older 008.

-- Manual / project columns (008 also adds the hr_attendance ones before its indexes).
ALTER TABLE hr_attendance ADD COLUMN IF NOT EXISTS project_id INTEGER REFERENCES tbl_project(project_id);
ALTER TABLE hr_attendance ADD COLUMN IF NOT EXISTS site_id    INTEGER REFERENCES tbl_project_sites(site_id);
ALTER TABLE hr_attendance ADD COLUMN IF NOT EXISTS source     VARCHAR(8) NOT NULL DEFAULT 'auto' CHECK (source IN ('auto', 'manual'));
ALTER TABLE hr_attendance ADD COLUMN IF NOT EXISTS remarks    VARCHAR(255);
ALTER TABLE hr_attendance ADD COLUMN IF NOT EXISTS updated_by INTEGER REFERENCES users(user_id);
CREATE INDEX IF NOT EXISTS idx_hr_attendance_project_site_date ON hr_attendance (company_id, project_id, site_id, attendance_date);

ALTER TABLE hr_overtime ADD COLUMN IF NOT EXISTS source  VARCHAR(8) NOT NULL DEFAULT 'auto' CHECK (source IN ('auto', 'manual'));
ALTER TABLE hr_overtime ADD COLUMN IF NOT EXISTS remarks VARCHAR(255);

ALTER TABLE hr_timesheets ADD COLUMN IF NOT EXISTS site_id INTEGER REFERENCES tbl_project_sites(site_id);
ALTER TABLE hr_timesheets ADD COLUMN IF NOT EXISTS source  VARCHAR(8) NOT NULL DEFAULT 'auto' CHECK (source IN ('auto', 'manual'));
ALTER TABLE hr_timesheets ADD COLUMN IF NOT EXISTS remarks VARCHAR(255);

-- A sales order must point at a real quotation. Added NOT VALID so existing rows
-- are not rejected; validated only when every existing row is clean.
DO $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'tbl_sales_order_quotation_id_fkey') THEN
        ALTER TABLE tbl_sales_order
            ADD CONSTRAINT tbl_sales_order_quotation_id_fkey
            FOREIGN KEY (quotation_id) REFERENCES tbl_quotation(quotation_id) NOT VALID;
    END IF;
    BEGIN
        ALTER TABLE tbl_sales_order VALIDATE CONSTRAINT tbl_sales_order_quotation_id_fkey;
    EXCEPTION WHEN foreign_key_violation THEN
        RAISE NOTICE 'tbl_sales_order has rows with a missing quotation; constraint left NOT VALID. Fix those rows, then VALIDATE it.';
    END;
END $$;
