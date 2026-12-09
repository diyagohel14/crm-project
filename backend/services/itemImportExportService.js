// services/itemImportExportService.js
//
// Excel import (.xlsx or .csv) / export (.xlsx) for the Item master.
//
// The sheet uses the names people see on screen (Item Type, Category, Unit code...)
// instead of database ids; ids are resolved against the company's masters here.
// Everything in this file is pure (no database access) so it can be unit tested:
//   parseItemWorkbook()  .xlsx/.csv buffer -> { presentKeys, rows }    (structure errors throw 400)
//   validateItemRows()   rows + masters    -> { creates, updates, errors }
//   buildItemWorkbook()  items + masters   -> .xlsx buffer (export, or empty import template)

import ExcelJS from "exceljs";

export const MAX_IMPORT_ROWS = 5000;
export const MAX_IMPORT_FILE_BYTES = 5 * 1024 * 1024; // 5 MB
export const ITEMS_SHEET_NAME = "Items";
const LISTS_SHEET_NAME = "Lists";
const INSTRUCTIONS_SHEET_NAME = "Instructions";

// Largest absolute values the DECIMAL(20,4) / DECIMAL(20,2) columns can hold.
const MAX_QTY = 1e16 - 1;
const MAX_RATE = 1e18 - 1;

/**
 * One entry per sheet column, in sheet order.
 *   key      tbl_items column the value is written to
 *   type     text | name | code | lookup | number | status
 *   lookup   which master a lookup column is resolved against
 */
export const ITEM_COLUMNS = [
  { header: "Item Code", key: "item_code", type: "code", maxLength: 200, width: 16,
    note: "Leave blank for a new item (a code is generated). Fill in an existing code to update that item." },
  { header: "Item Name", key: "item_name", type: "name", required: true, maxLength: 200, width: 32 },
  { header: "Item Type", key: "item_type", type: "lookup", lookup: "itemTypes", required: true, width: 18 },
  { header: "Category", key: "item_perent_category", type: "lookup", lookup: "categories", width: 20,
    note: "Main (parent) category name." },
  { header: "Sub Category", key: "item_category", type: "lookup", lookup: "subCategories", width: 20,
    note: "Must belong to the Category. If Category is blank it is taken from the sub category." },
  // Same rule as the manual item form (free text), limited to characters an HSN/SAC code can contain.
  { header: "HSN Code", key: "hsn_code", type: "text", maxLength: 100, pattern: /^[A-Za-z0-9 .\-/]+$/,
    patternMessage: "may contain only letters, digits, spaces and . - /", width: 12 },
  { header: "Description", key: "item_description", type: "text", maxLength: 255, width: 30 },
  { header: "Specification", key: "item_specification", type: "text", maxLength: 255, width: 30 },
  { header: "Unit", key: "unit_id", type: "lookup", lookup: "units", required: true, width: 12,
    note: "Unit code (e.g. PCS) or unit name." },
  { header: "Conversion Unit", key: "conv_unit_id", type: "lookup", lookup: "units", required: true, width: 16,
    note: "Unit code or name; use the same unit as Unit when there is no conversion." },
  { header: "Sales Currency", key: "sales_currency_id", type: "lookup", lookup: "currencies", width: 15,
    note: "Currency code (e.g. INR) or name." },
  { header: "Sales Qty", key: "sales_qty", type: "number", decimals: 4, max: MAX_QTY, width: 11 },
  { header: "Sales Convert Qty", key: "sales_convert_qty", type: "number", decimals: 4, max: MAX_QTY, width: 17 },
  { header: "Sales Rate", key: "sales_rate", type: "number", decimals: 2, max: MAX_RATE, width: 12 },
  { header: "Sales Conv Rate", key: "sales_conv_rate", type: "number", decimals: 2, max: MAX_RATE, width: 15 },
  { header: "Purchase Currency", key: "purchase_currency_id", type: "lookup", lookup: "currencies", width: 18,
    note: "Currency code (e.g. INR) or name." },
  { header: "Purchase Qty", key: "purchase_qty", type: "number", decimals: 4, max: MAX_QTY, width: 13 },
  { header: "Purchase Convert Qty", key: "purchase_convert_qty", type: "number", decimals: 4, max: MAX_QTY, width: 20 },
  { header: "Purchase Rate", key: "purchase_rate", type: "number", decimals: 2, max: MAX_RATE, width: 14 },
  { header: "Purchase Conv Rate", key: "purchase_conv_rate", type: "number", decimals: 2, max: MAX_RATE, width: 18 },
  { header: "Tax", key: "tax_id", type: "lookup", lookup: "taxes", width: 16, note: "Tax name as set up in the Tax master." },
  { header: "Status", key: "status", type: "status", width: 10, note: "Active or Inactive (blank = Active)." },
];

/** The tbl_items columns an import writes, in a fixed order. */
export const ITEM_DB_COLUMNS = ITEM_COLUMNS.map((c) => c.key);

const normalizeHeader = (h) => String(h ?? "").toLowerCase().replace(/[^a-z0-9]/g, "");
const normalizeName = (v) => String(v ?? "").trim().replace(/\s+/g, " ").toLowerCase();
const HEADER_LOOKUP = new Map(ITEM_COLUMNS.map((c) => [normalizeHeader(c.header), c]));

function badRequest(message, extra = {}) {
  return Object.assign(new Error(message), { status: 400, ...extra });
}

/** The plain value of an ExcelJS cell (rich text, formulas, hyperlinks and errors unwrapped). */
export function cellToValue(value) {
  if (value === null || value === undefined) return null;
  if (value instanceof Date) return value;
  if (typeof value !== "object") return value;
  if (Array.isArray(value.richText)) return value.richText.map((t) => t.text).join("");
  if ("result" in value || "formula" in value || "sharedFormula" in value) return cellToValue(value.result);
  if ("text" in value) return cellToValue(value.text);
  if ("error" in value) return { error: value.error };
  return String(value);
}

function isBlank(value) {
  return value === null || value === undefined || (typeof value === "string" && value.trim() === "");
}

export const SUPPORTED_IMPORT_EXTENSIONS = [".xlsx", ".csv"];
const UNSUPPORTED_FORMAT_MESSAGE =
  "Only Excel (.xlsx) and CSV (.csv) files are supported. In Excel use 'Save As' and pick 'Excel Workbook (.xlsx)' or 'CSV UTF-8 (Comma delimited)'.";

/**
 * Maps the header row to ITEM_COLUMNS, then collects the data rows.
 *   headerCells  [[columnNumber, rawValue], ...] of row 1
 *   eachDataRow  (callback(rowNumber, getValue(columnNumber))) - visits rows after the header
 * Shared by the .xlsx and .csv readers so both follow exactly the same rules.
 */
function collectRows(headerCells, eachDataRow) {
  const columnByIndex = new Map();
  const seen = new Set();
  const unknownHeaders = [];
  for (const [colNumber, raw] of headerCells) {
    if (isBlank(raw)) continue;
    const col = HEADER_LOOKUP.get(normalizeHeader(raw));
    if (!col) { unknownHeaders.push(String(raw).trim()); continue; }
    if (seen.has(col.key)) throw badRequest(`Column '${col.header}' appears more than once in the header row`);
    seen.add(col.key);
    columnByIndex.set(colNumber, col);
  }

  if (columnByIndex.size === 0) {
    throw badRequest("The first row must contain the column headers. Download the import template to see the expected layout.");
  }
  const missing = ITEM_COLUMNS.filter((c) => c.required && !seen.has(c.key)).map((c) => c.header);
  if (missing.length) throw badRequest(`Required column(s) missing from the header row: ${missing.join(", ")}`);

  const rows = [];
  eachDataRow((rowNumber, getValue) => {
    const values = {};
    let hasValue = false;
    for (const [colNumber, col] of columnByIndex) {
      const v = getValue(colNumber);
      values[col.key] = v;
      if (!isBlank(v)) hasValue = true;
    }
    if (!hasValue) return; // blank lines are ignored
    if (rows.length >= MAX_IMPORT_ROWS) {
      throw badRequest(`The file has more than ${MAX_IMPORT_ROWS} item rows. Split it into smaller files.`);
    }
    rows.push({ rowNumber, values });
  });
  if (rows.length === 0) throw badRequest("The file has no item rows below the header row");

  return { presentKeys: [...seen], unknownHeaders, rows };
}

async function parseXlsx(buffer) {
  const workbook = new ExcelJS.Workbook();
  try {
    await workbook.xlsx.load(buffer);
  } catch {
    throw badRequest("The file could not be read as an Excel workbook. It may be damaged or password protected.");
  }

  const sheet = workbook.getWorksheet(ITEMS_SHEET_NAME) ?? workbook.worksheets.find((ws) => ws.name !== INSTRUCTIONS_SHEET_NAME && ws.name !== LISTS_SHEET_NAME);
  if (!sheet) throw badRequest(`The workbook has no '${ITEMS_SHEET_NAME}' sheet`);

  const headerCells = [];
  sheet.getRow(1).eachCell({ includeEmpty: false }, (cell, colNumber) => headerCells.push([colNumber, cellToValue(cell.value)]));

  // eachRow visits only rows that exist in the file (a formatted-but-empty column
  // can make rowCount a million; walking that with getRow would allocate every row).
  const result = collectRows(headerCells, (visit) => {
    sheet.eachRow({ includeEmpty: false }, (row, rowNumber) => {
      if (rowNumber === 1) return;
      visit(rowNumber, (colNumber) => cellToValue(row.getCell(colNumber).value));
    });
  });
  return { sheetName: sheet.name, format: "xlsx", ...result };
}

/**
 * Text of a CSV file. Excel's "CSV UTF-8" adds a BOM; its plain "CSV" is saved in
 * the Windows code page, so bytes that are not valid UTF-8 are read as Windows-1252.
 */
function decodeCsv(buffer) {
  let text;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(buffer);
  } catch {
    text = new TextDecoder("windows-1252").decode(buffer);
  }
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

/**
 * RFC 4180 CSV -> array of records (arrays of strings). Handles quoted fields,
 * doubled quotes ("") and line breaks inside quotes. Values stay text, so codes
 * such as 00012 keep their leading zeros. The delimiter is ',' unless the header
 * line uses ';' (Excel in comma-decimal locales) or a tab.
 */
export function parseCsvText(text) {
  const firstLine = text.slice(0, text.search(/\r?\n|$/));
  const count = (ch) => firstLine.split(ch).length - 1;
  const delimiter = [",", ";", "\t"].reduce((best, ch) => (count(ch) > count(best) ? ch : best), ",");

  const records = [];
  let record = [];
  let field = "";
  let inQuotes = false;
  let fieldStarted = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') { field += '"'; i++; } else inQuotes = false;
      } else {
        field += ch;
      }
      continue;
    }
    if (ch === '"' && !fieldStarted) { inQuotes = true; fieldStarted = true; continue; }
    if (ch === delimiter) { record.push(field); field = ""; fieldStarted = false; continue; }
    if (ch === "\r" || ch === "\n") {
      if (ch === "\r" && text[i + 1] === "\n") i++;
      record.push(field);
      records.push(record);
      record = []; field = ""; fieldStarted = false;
      continue;
    }
    field += ch;
    fieldStarted = true;
  }
  if (inQuotes) throw badRequest("The CSV file has a quoted value that is never closed");
  if (fieldStarted || field !== "" || record.length) { record.push(field); records.push(record); }
  return records;
}

function parseCsv(buffer) {
  if (buffer.includes(0)) {
    throw badRequest("The .csv file contains binary data. Save it again from Excel as 'CSV UTF-8 (Comma delimited)'.");
  }
  const records = parseCsvText(decodeCsv(buffer));
  if (records.length === 0) throw badRequest("The file has no item rows below the header row");

  const headerCells = records[0].map((value, i) => [i + 1, value]);
  const result = collectRows(headerCells, (visit) => {
    for (let r = 1; r < records.length; r++) {
      const record = records[r];
      visit(r + 1, (colNumber) => {
        const v = record[colNumber - 1];
        return v === undefined || v.trim() === "" ? null : v;
      });
    }
  });
  return { sheetName: null, format: "csv", ...result };
}

/**
 * Reads an item import file: .xlsx (the Items sheet) or .csv. The format is taken
 * from the file's content, not only its name; legacy .xls is refused with advice.
 * Throws a 400 error for anything that is not a usable item sheet.
 */
export async function parseItemWorkbook(buffer, { fileName = "" } = {}) {
  if (!Buffer.isBuffer(buffer) || buffer.length === 0) throw badRequest("The uploaded file is empty");
  const extension = String(fileName).toLowerCase().match(/\.[a-z0-9]+$/)?.[0] ?? "";

  // .xlsx files are ZIP archives.
  if (buffer.length >= 4 && buffer.readUInt32LE(0) === 0x04034b50) return parseXlsx(buffer);

  // Legacy Excel 97-2003 (.xls) is an OLE compound file: it cannot be read reliably here.
  if (buffer.length >= 8 && buffer.readUInt32BE(0) === 0xd0cf11e0 && buffer.readUInt32BE(4) === 0xa1b11ae1) {
    throw badRequest("Old Excel 97-2003 (.xls) files are not supported. Open it in Excel and save it as 'Excel Workbook (.xlsx)' or 'CSV UTF-8 (Comma delimited)'.");
  }

  if (extension === ".csv") return parseCsv(buffer);
  throw badRequest(UNSUPPORTED_FORMAT_MESSAGE);
}

/**
 * Builds lookup maps from the company's masters.
 * masters: { itemTypes, categories, units, currencies, taxes, items } as database rows.
 */
export function buildLookups(masters) {
  const byName = (rows, nameKey) => {
    const map = new Map();
    for (const row of rows ?? []) {
      const key = normalizeName(row[nameKey]);
      if (!key) continue;
      if (!map.has(key)) map.set(key, []);
      map.get(key).push(row);
    }
    return map;
  };
  const addKeys = (map, rows, keyFn) => {
    for (const row of rows ?? []) {
      for (const key of keyFn(row)) {
        if (!key) continue;
        if (!map.has(key)) map.set(key, []);
        if (!map.get(key).includes(row)) map.get(key).push(row);
      }
    }
    return map;
  };

  const categories = masters.categories ?? [];
  const topCategories = categories.filter((c) => c.parent_category_id === null || c.parent_category_id === undefined);
  const subCategories = categories.filter((c) => c.parent_category_id !== null && c.parent_category_id !== undefined);

  return {
    itemTypes: byName(masters.itemTypes, "item_type_name"),
    categories: byName(topCategories, "category_name"),
    subCategories: byName(subCategories, "category_name"),
    categoryById: new Map(categories.map((c) => [Number(c.category_id), c])),
    units: addKeys(new Map(), masters.units, (u) => [normalizeName(u.unit_code), normalizeName(u.unit_name)]),
    currencies: addKeys(new Map(), masters.currencies, (c) => [normalizeName(c.currency_code), normalizeName(c.currency_name)]),
    taxes: byName(masters.taxes, "tax_name"),
    itemsByCode: new Map((masters.items ?? []).filter((i) => i.item_code).map((i) => [normalizeName(i.item_code), i])),
    itemsByName: byName(masters.items, "item_name"),
  };
}

const LOOKUP_LABELS = {
  itemTypes: "item type", categories: "category", subCategories: "sub category",
  units: "unit", currencies: "currency", taxes: "tax",
};
const ID_COLUMN = {
  itemTypes: "item_type_id", categories: "category_id", subCategories: "category_id",
  units: "unit_id", currencies: "currency_id", taxes: "tax_id",
};

function resolveLookup(col, raw, lookups, parentCategoryId) {
  const text = String(raw).trim();
  let candidates = lookups[col.lookup].get(normalizeName(text)) ?? [];
  if (col.lookup === "subCategories" && parentCategoryId) {
    candidates = candidates.filter((c) => Number(c.parent_category_id) === Number(parentCategoryId));
  }
  const label = LOOKUP_LABELS[col.lookup];
  if (candidates.length === 0) {
    if (col.lookup === "subCategories" && parentCategoryId) {
      return { error: `Sub category '${text}' was not found under the selected Category` };
    }
    return { error: `${label[0].toUpperCase()}${label.slice(1)} '${text}' was not found in the master` };
  }
  const active = candidates.filter((c) => (c.status ?? "active") === "active");
  if (active.length === 0) return { error: `${label[0].toUpperCase()}${label.slice(1)} '${text}' is inactive` };
  if (active.length > 1) {
    return { error: `${label[0].toUpperCase()}${label.slice(1)} '${text}' matches more than one record; make the name unique in the master` };
  }
  return { id: Number(active[0][ID_COLUMN[col.lookup]]), row: active[0] };
}

function parseNumber(raw) {
  if (typeof raw === "number") return raw;
  if (raw instanceof Date) return NaN;
  const text = String(raw).trim().replace(/,/g, "");
  if (!/^[-+]?(\d+\.?\d*|\.\d+)([eE][-+]?\d+)?$/.test(text)) return NaN;
  return Number(text);
}

const roundTo = (n, decimals) => {
  const f = 10 ** decimals;
  return Math.round((n + Number.EPSILON) * f) / f;
};

/**
 * Validates every row and splits them into new items and updates of existing items.
 *
 * @param {Array<{rowNumber:number, values:object}>} rows  from parseItemWorkbook
 * @param {object} lookups   from buildLookups
 * @param {object} options   { presentKeys: string[], canUpdate: boolean }
 * @returns {{ creates: object[], updates: object[], errors: Array<{row:number, column:string|null, message:string}> }}
 */
export function validateItemRows(rows, lookups, { presentKeys = ITEM_DB_COLUMNS, canUpdate = true } = {}) {
  const errors = [];
  const creates = [];
  const updates = [];
  const present = new Set(presentKeys);
  const namesInFile = new Map(); // normalized name -> first row number
  const codesInFile = new Map();

  for (const { rowNumber, values } of rows) {
    const rowErrors = [];
    const fail = (col, message) => rowErrors.push({ row: rowNumber, column: col ? col.header : null, message });
    const item = {};

    for (const col of ITEM_COLUMNS) {
      if (!present.has(col.key)) continue;
      const raw = values[col.key];
      if (raw && typeof raw === "object" && "error" in raw) { fail(col, `contains a formula error (${raw.error})`); continue; }
      if (isBlank(raw)) {
        if (col.required) fail(col, "is required");
        item[col.key] = null;
        continue;
      }

      switch (col.type) {
        case "text":
        case "name":
        case "code": {
          const text = raw instanceof Date ? raw.toISOString().slice(0, 10) : String(raw).trim().replace(/\s+/g, " ");
          if (text.length > col.maxLength) { fail(col, `must be at most ${col.maxLength} characters`); break; }
          if (col.pattern && !col.pattern.test(text)) { fail(col, col.patternMessage); break; }
          item[col.key] = text;
          break;
        }
        case "number": {
          const n = parseNumber(raw);
          if (!Number.isFinite(n)) { fail(col, `must be a number (got '${String(raw).trim()}')`); break; }
          if (n < 0) { fail(col, "cannot be negative"); break; }
          if (n > col.max) { fail(col, "is too large"); break; }
          item[col.key] = roundTo(n, col.decimals);
          break;
        }
        case "status": {
          const s = String(raw).trim().toLowerCase();
          if (s !== "active" && s !== "inactive") { fail(col, "must be Active or Inactive"); break; }
          item[col.key] = s;
          break;
        }
        case "lookup":
          // resolved below, after Category, so Sub Category can be checked against it
          break;
        default:
          break;
      }
    }

    // Lookups (Category before Sub Category).
    for (const col of ITEM_COLUMNS) {
      if (col.type !== "lookup" || !present.has(col.key)) continue;
      const raw = values[col.key];
      if (isBlank(raw) || (raw && typeof raw === "object" && "error" in raw)) continue;
      const parentId = col.lookup === "subCategories" ? item.item_perent_category : null;
      if (col.lookup === "subCategories" && present.has("item_perent_category") && !isBlank(values.item_perent_category) && !parentId) {
        continue; // Category itself was invalid; that error is already reported
      }
      const resolved = resolveLookup(col, raw, lookups, parentId);
      if (resolved.error) { fail(col, resolved.error); continue; }
      item[col.key] = resolved.id;
      // A sub category given without a category brings its parent with it.
      if (col.lookup === "subCategories" && !item.item_perent_category) {
        item.item_perent_category = Number(resolved.row.parent_category_id);
      }
    }

    if (!item.status && present.has("status")) item.status = "active";

    // New item or update of an existing one?
    let existing = null;
    if (item.item_code) {
      const codeKey = normalizeName(item.item_code);
      if (codesInFile.has(codeKey)) {
        fail(ITEM_COLUMNS[0], `'${item.item_code}' is repeated (first used on row ${codesInFile.get(codeKey)})`);
      } else {
        codesInFile.set(codeKey, rowNumber);
      }
      existing = lookups.itemsByCode.get(codeKey) ?? null;
      if (!existing) fail(ITEM_COLUMNS[0], `No existing item has code '${item.item_code}'. Leave Item Code blank to create a new item.`);
      else if (!canUpdate) fail(ITEM_COLUMNS[0], "You do not have permission to update existing items");
    }

    if (item.item_name) {
      const nameKey = normalizeName(item.item_name);
      if (namesInFile.has(nameKey)) {
        fail(ITEM_COLUMNS[1], `'${item.item_name}' is repeated in the file (first used on row ${namesInFile.get(nameKey)})`);
      } else {
        namesInFile.set(nameKey, rowNumber);
      }
      const clash = (lookups.itemsByName.get(nameKey) ?? []).find((i) => !existing || Number(i.item_id) !== Number(existing.item_id));
      if (clash) fail(ITEM_COLUMNS[1], `An item named '${item.item_name}' already exists (code ${clash.item_code ?? clash.item_id})`);
    }

    if (rowErrors.length) { errors.push(...rowErrors); continue; }

    if (existing) {
      delete item.item_code;
      updates.push({ rowNumber, item_id: Number(existing.item_id), item_code: existing.item_code, ...item });
    } else {
      delete item.item_code;
      creates.push({ rowNumber, ...item });
    }
  }

  return { creates, updates, errors };
}

/** Display text used in the sheet for an item's master references. */
function displayValues(item, masters) {
  const find = (rows, idKey, id) => (id === null || id === undefined ? null : (rows ?? []).find((r) => Number(r[idKey]) === Number(id)));
  const unitText = (id) => { const u = find(masters.units, "unit_id", id); return u ? (u.unit_code || u.unit_name) : null; };
  const currencyText = (id) => { const c = find(masters.currencies, "currency_id", id); return c ? (c.currency_code || c.currency_name) : null; };
  return {
    item_type: find(masters.itemTypes, "item_type_id", item.item_type)?.item_type_name ?? null,
    item_perent_category: find(masters.categories, "category_id", item.item_perent_category)?.category_name ?? null,
    item_category: find(masters.categories, "category_id", item.item_category)?.category_name ?? null,
    unit_id: unitText(item.unit_id),
    conv_unit_id: unitText(item.conv_unit_id),
    sales_currency_id: currencyText(item.sales_currency_id),
    purchase_currency_id: currencyText(item.purchase_currency_id),
    tax_id: find(masters.taxes, "tax_id", item.tax_id)?.tax_name ?? null,
    status: item.status ? item.status[0].toUpperCase() + item.status.slice(1) : null,
  };
}

/**
 * Builds the .xlsx used both for export (items given) and as the empty import template.
 * The Items sheet has dropdowns fed from a Lists sheet of active master values, so a
 * file exported here can be edited and imported back unchanged.
 */
export async function buildItemWorkbook({ items = [], masters, template = false }) {
  const workbook = new ExcelJS.Workbook();
  workbook.creator = "ERP-CRM";
  workbook.created = new Date();

  const sheet = workbook.addWorksheet(ITEMS_SHEET_NAME, { views: [{ state: "frozen", ySplit: 1 }] });
  sheet.columns = ITEM_COLUMNS.map((c) => ({ header: c.required ? `${c.header} *` : c.header, key: c.key, width: c.width }));
  const header = sheet.getRow(1);
  header.font = { bold: true, color: { argb: "FFFFFFFF" } };
  header.alignment = { vertical: "middle" };
  ITEM_COLUMNS.forEach((c, i) => {
    const cell = header.getCell(i + 1);
    cell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: c.required ? "FFB4382F" : "FF2F5597" } };
    if (c.note) cell.note = c.note;
  });

  for (const item of items) {
    const shown = displayValues(item, masters);
    const row = {};
    for (const c of ITEM_COLUMNS) {
      if (c.key in shown) row[c.key] = shown[c.key];
      else if (c.type === "number") row[c.key] = item[c.key] === null || item[c.key] === undefined ? null : Number(item[c.key]);
      else row[c.key] = item[c.key] ?? null;
    }
    sheet.addRow(row);
  }

  // Lists sheet: valid values for the dropdowns (active records only).
  const active = (rows) => (rows ?? []).filter((r) => (r.status ?? "active") === "active");
  const lists = workbook.addWorksheet(LISTS_SHEET_NAME);
  const listColumns = [
    { key: "itemTypes", header: "Item Types", values: active(masters.itemTypes).map((r) => r.item_type_name) },
    { key: "categories", header: "Categories", values: active(masters.categories).filter((r) => r.parent_category_id === null || r.parent_category_id === undefined).map((r) => r.category_name) },
    { key: "subCategories", header: "Sub Categories", values: active(masters.categories).filter((r) => r.parent_category_id !== null && r.parent_category_id !== undefined).map((r) => r.category_name) },
    { key: "units", header: "Units", values: active(masters.units).map((r) => r.unit_code || r.unit_name) },
    { key: "currencies", header: "Currencies", values: active(masters.currencies).map((r) => r.currency_code || r.currency_name) },
    { key: "taxes", header: "Taxes", values: active(masters.taxes).map((r) => r.tax_name) },
    { key: "status", header: "Status", values: ["Active", "Inactive"] },
  ];
  const listRange = {};
  listColumns.forEach((lc, i) => {
    const letter = String.fromCharCode(65 + i);
    const values = [...new Set(lc.values.filter((v) => !isBlank(v)).map((v) => String(v).trim()))];
    lists.getCell(`${letter}1`).value = lc.header;
    lists.getCell(`${letter}1`).font = { bold: true };
    values.forEach((v, j) => { lists.getCell(`${letter}${j + 2}`).value = v; });
    lists.getColumn(i + 1).width = 22;
    if (values.length) listRange[lc.key] = `${LISTS_SHEET_NAME}!$${letter}$2:$${letter}$${values.length + 1}`;
  });

  // Dropdowns on the Items sheet. They only suggest values: the import validates every cell anyway.
  const lastRow = Math.max(MAX_IMPORT_ROWS + 1, items.length + 1);
  ITEM_COLUMNS.forEach((c, i) => {
    const rangeKey = c.type === "status" ? "status" : c.lookup;
    const formula = rangeKey && listRange[rangeKey];
    if (!formula) return;
    const letter = sheet.getColumn(i + 1).letter;
    sheet.dataValidations.add(`${letter}2:${letter}${lastRow}`, {
      type: "list", allowBlank: !c.required, formulae: [formula],
      showErrorMessage: true, errorStyle: "warning",
      errorTitle: c.header, error: `Pick a ${c.header} from the list (see the ${LISTS_SHEET_NAME} sheet).`,
    });
  });

  if (template) {
    const help = workbook.addWorksheet(INSTRUCTIONS_SHEET_NAME);
    help.columns = [{ header: "Column", key: "column", width: 24 }, { header: "Required", key: "required", width: 10 }, { header: "How to fill it", key: "help", width: 90 }];
    help.getRow(1).font = { bold: true };
    for (const c of ITEM_COLUMNS) {
      const rule = c.type === "number" ? `Number, 0 or more (up to ${c.decimals} decimals).`
        : c.type === "lookup" ? `Must match a value in the ${LISTS_SHEET_NAME} sheet.`
        : c.maxLength ? `Text, at most ${c.maxLength} characters.` : "";
      help.addRow({ column: c.header, required: c.required ? "Yes" : "No", help: [c.note, rule].filter(Boolean).join(" ") });
    }
    help.addRow({});
    help.addRow({ column: "Limits", help: `Upload this file as .xlsx, or save the Items sheet as "CSV UTF-8 (Comma delimited)" (.csv) - keep the header row. At most ${MAX_IMPORT_ROWS} item rows and ${MAX_IMPORT_FILE_BYTES / 1024 / 1024} MB per file. Blank rows are ignored.` });
    help.addRow({ column: "Duplicates", help: "Item names must be unique, in the file and in the system (not case sensitive)." });
    help.addRow({ column: "Errors", help: "If any row has an error nothing is imported; every error is listed with its row number." });
  }

  // Keep the Items sheet first and active.
  workbook.views = [{ activeTab: 0 }];
  return Buffer.from(await workbook.xlsx.writeBuffer());
}
