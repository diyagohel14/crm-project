-- 010_master_fields.sql
--
-- Brings EXISTING company databases in line with columns that were added to
-- sql/02_company_db_schema.sql after those companies were provisioned.
-- 02 only runs for brand-new companies, so without this the master screens
-- (Department, Designation, Payment Terms, Cr/Dr Reason, Branch) and Leads fail
-- with "column ... does not exist" on older tenants.
--
-- Idempotent: safe to run any number of times (npm run hrms:migrate runs it).

ALTER TABLE IF EXISTS departments      ADD COLUMN IF NOT EXISTS description TEXT;
ALTER TABLE IF EXISTS designations     ADD COLUMN IF NOT EXISTS description TEXT;
ALTER TABLE IF EXISTS payment_terms    ADD COLUMN IF NOT EXISTS description TEXT;
ALTER TABLE IF EXISTS cr_dr_reason_mst ADD COLUMN IF NOT EXISTS description TEXT;
ALTER TABLE IF EXISTS branch_mst       ADD COLUMN IF NOT EXISTS address VARCHAR(255);
ALTER TABLE IF EXISTS branch_mst       ADD COLUMN IF NOT EXISTS branch_code VARCHAR(20);
CREATE UNIQUE INDEX IF NOT EXISTS idx_branch_mst_branch_code ON branch_mst (branch_code);
ALTER TABLE IF EXISTS tbl_lead         ADD COLUMN IF NOT EXISTS address_line1 VARCHAR(255);
