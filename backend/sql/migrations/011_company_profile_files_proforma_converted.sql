-- 011_company_profile_files_proforma_converted.sql
--
-- Brings EXISTING company databases in line with the 2026-12-07 schema change
-- ("database small change"), which sql/02_company_db_schema.sql only applies to
-- newly provisioned companies:
--   * tbl_company_profile.logo / authorized_signature: VARCHAR(255) -> TEXT,
--     so long values (e.g. images stored as data URLs) no longer fail with
--     "value too long for type character varying(255)".
--   * tbl_proforma.status: allows the new 'converted' status.
--
-- Idempotent: safe to run any number of times (npm run hrms:migrate runs it).

ALTER TABLE IF EXISTS tbl_company_profile ALTER COLUMN logo TYPE TEXT;
ALTER TABLE IF EXISTS tbl_company_profile ALTER COLUMN authorized_signature TYPE TEXT;

DO $$
DECLARE
    c record;
BEGIN
    IF to_regclass('tbl_proforma') IS NULL THEN
        RETURN;
    END IF;
    -- Drop whichever CHECK constraint currently limits status (its generated name can differ).
    FOR c IN
        SELECT conname FROM pg_constraint
         WHERE conrelid = 'tbl_proforma'::regclass AND contype = 'c'
           AND pg_get_constraintdef(oid) ILIKE '%status%'
    LOOP
        EXECUTE format('ALTER TABLE tbl_proforma DROP CONSTRAINT %I', c.conname);
    END LOOP;
    ALTER TABLE tbl_proforma ADD CONSTRAINT tbl_proforma_status_check
        CHECK (status IN ('draft', 'sent', 'viewed', 'accepted', 'rejected', 'expired', 'revised', 'converted'));
END $$;
