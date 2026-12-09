// controllers/itemImportExportController.js
//
// Excel import / export for the Item master.
//   GET  /api/items/items/export            all items as .xlsx (re-importable)
//   GET  /api/items/items/import/template   empty .xlsx with dropdowns + instructions
//   POST /api/items/items/import            multipart field "file" (.xlsx or .csv)
//        ?dryRun=true      validate only, save nothing (preview)
//        ?skipInvalid=true save the valid rows, report the invalid ones
//        default           all or nothing: any invalid row -> 422 and nothing is saved
//
// Rows with an Item Code update that existing item; rows without one create a new
// item with a generated code. Validation lives in services/itemImportExportService.js.

import { getCompanyPool } from "../config/companyPoolManager.js";
import { logAudit } from "../services/authService.js";
import { hasPermission } from "../services/permissionService.js";
import { getNextSeriesBatch } from "../services/seriesService.js";
import { DOCUMENT_TYPES } from "../constants/documentTypes.js";
import { getRequestInfo } from "../utils/crypto.js";
import {
  ITEM_COLUMNS, ITEM_DB_COLUMNS, buildItemWorkbook, buildLookups, parseItemWorkbook, validateItemRows,
} from "../services/itemImportExportService.js";

const XLSX_CONTENT_TYPE = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
const WRITE_CHUNK = 500;          // rows per INSERT/UPDATE statement
const MAX_ERRORS_RETURNED = 1000; // keep the response a sane size for very bad files

// SQL type of each importable column, for json_to_recordset.
const SQL_TYPE = Object.fromEntries(ITEM_COLUMNS.map((c) => [
  c.key, c.type === "lookup" ? "integer" : c.type === "number" ? "numeric" : "text",
]));

// Sequential on purpose: `db` may be a single transaction client, which must not run queries concurrently.
async function loadMasters(db, companyId) {
  const itemTypes = await db.query(`SELECT item_type_id, item_type_name, status FROM item_type WHERE is_deleted = FALSE AND company_id = $1`, [companyId]);
  const categories = await db.query(`SELECT category_id, category_name, parent_category_id, status FROM item_categories WHERE is_deleted = FALSE AND company_id = $1`, [companyId]);
  const units = await db.query(`SELECT unit_id, unit_name, unit_code, status FROM units_of_measure WHERE is_deleted = FALSE ORDER BY unit_name`);
  const currencies = await db.query(`SELECT currency_id, currency_name, currency_code, status FROM currency_mst WHERE is_deleted = FALSE ORDER BY currency_name`);
  const taxes = await db.query(`SELECT tax_id, tax_name, status FROM tax_types WHERE is_deleted = FALSE ORDER BY tax_name`);
  const items = await db.query(`SELECT item_id, item_code, item_name FROM tbl_items WHERE is_deleted = FALSE AND company_id = $1`, [companyId]);
  return {
    itemTypes: itemTypes.rows, categories: categories.rows, units: units.rows,
    currencies: currencies.rows, taxes: taxes.rows, items: items.rows,
  };
}

function sendWorkbook(res, buffer, filename) {
  res.setHeader("Content-Type", XLSX_CONTENT_TYPE);
  res.setHeader("Content-Disposition", `attachment; filename="${filename}"`);
  res.setHeader("Content-Length", buffer.length);
  res.setHeader("Cache-Control", "no-store");
  return res.status(200).end(buffer);
}

const isTrue = (v) => ["true", "1", "yes"].includes(String(v ?? "").trim().toLowerCase());
const today = () => new Date().toISOString().slice(0, 10);

export async function exportItems(req, res) {
  const { companyId } = req.user;
  try {
    const status = req.query.status ? String(req.query.status).trim().toLowerCase() : null;
    if (status && !["active", "inactive"].includes(status)) {
      return res.status(400).json({ success: false, error: "status must be 'active' or 'inactive'" });
    }
    const companyPool = await getCompanyPool(companyId);
    const masters = await loadMasters(companyPool, companyId);
    const items = await companyPool.query(
      `SELECT ${["item_id", ...ITEM_DB_COLUMNS].join(", ")} FROM tbl_items
        WHERE company_id = $1 AND is_deleted = FALSE AND ($2::text IS NULL OR status = $2)
        ORDER BY item_id`,
      [companyId, status]
    );
    const buffer = await buildItemWorkbook({ items: items.rows, masters });
    return sendWorkbook(res, buffer, `items_${today()}.xlsx`);
  } catch (err) {
    console.error("[exportItems]", err);
    return res.status(500).json({ success: false, error: "Failed to export items", details: err.message });
  }
}

export async function downloadItemImportTemplate(req, res) {
  const { companyId } = req.user;
  try {
    const companyPool = await getCompanyPool(companyId);
    const masters = await loadMasters(companyPool, companyId);
    const buffer = await buildItemWorkbook({ masters, template: true });
    return sendWorkbook(res, buffer, "item_import_template.xlsx");
  } catch (err) {
    console.error("[downloadItemImportTemplate]", err);
    return res.status(500).json({ success: false, error: "Failed to build the import template", details: err.message });
  }
}

async function insertItems(client, rows, codes, { userId, companyId }) {
  const created = [];
  for (let i = 0; i < rows.length; i += WRITE_CHUNK) {
    const chunk = rows.slice(i, i + WRITE_CHUNK).map((row, j) => ({ ...row, item_code: codes[i + j] }));
    const cols = ITEM_DB_COLUMNS; // item_code first, then every importable column
    const recordDef = cols.map((c) => `${c} ${SQL_TYPE[c]}`).join(", ");
    const select = cols.map((c) => (c === "status" ? "COALESCE(r.status, 'active')" : `r.${c}`)).join(", ");
    const result = await client.query(
      `INSERT INTO tbl_items (${cols.join(", ")}, user_id, company_id)
       SELECT ${select}, $2, $3 FROM json_to_recordset($1::json) AS r(${recordDef})
       RETURNING item_id, item_code, item_name`,
      [JSON.stringify(chunk.map((row) => Object.fromEntries(cols.map((c) => [c, row[c] ?? null])))), userId, companyId]
    );
    const rowByCode = new Map(chunk.map((row) => [row.item_code, row.rowNumber]));
    for (const r of result.rows) created.push({ row: rowByCode.get(r.item_code), ...r });
  }
  return created;
}

async function updateItems(client, rows, columns, { companyId }) {
  const updated = [];
  const before = [];
  for (let i = 0; i < rows.length; i += WRITE_CHUNK) {
    const chunk = rows.slice(i, i + WRITE_CHUNK);
    const ids = chunk.map((r) => r.item_id);
    const old = await client.query(
      `SELECT * FROM tbl_items WHERE company_id = $1 AND item_id = ANY($2::int[]) AND is_deleted = FALSE FOR UPDATE`,
      [companyId, ids]
    );
    before.push(...old.rows);
    const recordDef = ["item_id integer", ...columns.map((c) => `${c} ${SQL_TYPE[c]}`)].join(", ");
    const set = columns.map((c) => (c === "status" ? "status = COALESCE(r.status, 'active')" : `${c} = r.${c}`)).join(", ");
    const result = await client.query(
      `UPDATE tbl_items AS t SET ${set}, updated_at = CURRENT_TIMESTAMP
         FROM json_to_recordset($1::json) AS r(${recordDef})
        WHERE t.item_id = r.item_id AND t.company_id = $2 AND t.is_deleted = FALSE
        RETURNING t.item_id, t.item_code, t.item_name`,
      [JSON.stringify(chunk.map((row) => Object.fromEntries([["item_id", row.item_id], ...columns.map((c) => [c, row[c] ?? null])]))), companyId]
    );
    const rowById = new Map(chunk.map((row) => [row.item_id, row.rowNumber]));
    for (const r of result.rows) updated.push({ row: rowById.get(r.item_id), ...r });
  }
  return { updated, before };
}

export async function importItems(req, res) {
  const { companyId, userId, roleId, financialYearId } = req.user;
  const { ipAddress, deviceInfo } = getRequestInfo(req);
  const dryRun = isTrue(req.query.dryRun ?? req.body?.dryRun);
  const skipInvalid = isTrue(req.query.skipInvalid ?? req.body?.skipInvalid);

  if (!req.file) {
    return res.status(400).json({ success: false, error: "Upload the Excel (.xlsx) or CSV (.csv) file in a form field named 'file'" });
  }

  let parsed;
  try {
    parsed = await parseItemWorkbook(req.file.buffer, { fileName: req.file.originalname });
  } catch (err) {
    if (err.status === 400) return res.status(400).json({ success: false, error: err.message });
    console.error("[importItems] parse", err);
    return res.status(500).json({ success: false, error: "Failed to read the uploaded file", details: err.message });
  }

  const warnings = parsed.unknownHeaders.map((h) => `Column '${h}' is not recognised and was ignored`);
  const canUpdate = hasPermission(req.user.permissions ?? [], "items:update");

  const companyPool = await getCompanyPool(companyId);
  const client = await companyPool.connect();
  try {
    await client.query("BEGIN");
    // One import per company at a time, so two files cannot create the same item name.
    await client.query(`SELECT pg_advisory_xact_lock(hashtext('tbl_items_import:' || $1::text))`, [companyId]);

    const masters = await loadMasters(client, companyId);
    const { creates, updates, errors } = validateItemRows(parsed.rows, buildLookups(masters), {
      presentKeys: parsed.presentKeys, canUpdate,
    });

    const invalidRows = new Set(errors.map((e) => e.row)).size;
    const summary = { totalRows: parsed.rows.length, toCreate: creates.length, toUpdate: updates.length, invalidRows };
    const errorList = errors.slice(0, MAX_ERRORS_RETURNED);
    const errorsTruncated = errors.length > MAX_ERRORS_RETURNED;

    if (dryRun) {
      await client.query("ROLLBACK");
      return res.status(200).json({
        success: invalidRows === 0, dryRun: true,
        message: invalidRows === 0 ? "The file is valid and ready to import" : `${invalidRows} row(s) have errors`,
        summary, errors: errorList, errorsTruncated, warnings,
      });
    }

    if (invalidRows > 0 && !skipInvalid) {
      await client.query("ROLLBACK");
      return res.status(422).json({
        success: false,
        message: `Import failed: ${invalidRows} row(s) have errors. Nothing was imported - fix the rows listed and upload the file again.`,
        summary, errors: errorList, errorsTruncated, warnings,
      });
    }

    if (creates.length === 0 && updates.length === 0) {
      await client.query("ROLLBACK");
      return res.status(422).json({ success: false, message: "No valid rows to import", summary, errors: errorList, errorsTruncated, warnings });
    }

    // Item codes for the new rows, reserved inside this transaction.
    const codes = creates.length
      ? await getNextSeriesBatch(companyPool, { documentTypeId: DOCUMENT_TYPES.ITEM, companyId, userId, financialYearId, client }, creates.length)
      : [];
    const created = await insertItems(client, creates, codes, { userId, companyId });

    // Updates write only the columns present in the sheet; a missing column keeps its value.
    const updateColumns = new Set(parsed.presentKeys);
    if (updateColumns.has("item_category")) updateColumns.add("item_perent_category");
    updateColumns.delete("item_code");
    const { updated, before } = updates.length
      ? await updateItems(client, updates, ITEM_DB_COLUMNS.filter((c) => updateColumns.has(c)), { companyId })
      : { updated: [], before: [] };

    const audit = { user_id: userId, role_id: roleId, ip_address: ipAddress, device_info: deviceInfo, company_id: companyId };
    if (created.length) {
      await logAudit(client, {
        module_name: "Items", page_name: "Import Items", table_name: "tbl_items", table_id: null,
        action_type: "CREATE", action_description: `${created.length} item(s) created from Excel import '${req.file.originalname}'`,
        new_value: JSON.stringify(created), ...audit,
      });
    }
    if (updated.length) {
      await logAudit(client, {
        module_name: "Items", page_name: "Import Items", table_name: "tbl_items", table_id: null,
        action_type: "UPDATE", action_description: `${updated.length} item(s) updated from Excel import '${req.file.originalname}'`,
        old_value: JSON.stringify(before), new_value: JSON.stringify(updated), ...audit,
      });
    }

    await client.query("COMMIT");
    return res.status(200).json({
      success: true,
      message: `Import complete: ${created.length} created, ${updated.length} updated${invalidRows ? `, ${invalidRows} row(s) skipped because of errors` : ""}`,
      summary: { ...summary, created: created.length, updated: updated.length, skipped: invalidRows },
      created, updated, errors: errorList, errorsTruncated, warnings,
    });
  } catch (err) {
    await client.query("ROLLBACK").catch(() => { });
    console.error("[importItems]", err);
    if (err.code === "23505") {
      return res.status(409).json({ success: false, error: "An item code or name in the file already exists. Nothing was imported.", details: err.detail });
    }
    if (err.code === "23503") {
      return res.status(409).json({ success: false, error: "A referenced master record changed during the import. Nothing was imported; try again.", details: err.detail });
    }
    return res.status(500).json({ success: false, error: "Failed to import items. Nothing was imported.", details: err.message });
  } finally {
    client.release();
  }
}
