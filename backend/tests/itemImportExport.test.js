import test from "node:test";
import assert from "node:assert/strict";
import ExcelJS from "exceljs";

import {
  ITEM_COLUMNS, MAX_IMPORT_ROWS, buildItemWorkbook, buildLookups, cellToValue, parseCsvText, parseItemWorkbook, validateItemRows,
} from "../services/itemImportExportService.js";
import { getNextSeriesBatch } from "../services/seriesService.js";

const masters = {
  itemTypes: [
    { item_type_id: 1, item_type_name: "Raw Material", status: "active" },
    { item_type_id: 2, item_type_name: "Old Type", status: "inactive" },
  ],
  categories: [
    { category_id: 10, category_name: "Electrical", parent_category_id: null, status: "active" },
    { category_id: 11, category_name: "Cables", parent_category_id: 10, status: "active" },
    { category_id: 20, category_name: "Mechanical", parent_category_id: null, status: "active" },
    { category_id: 21, category_name: "Bolts", parent_category_id: 20, status: "active" },
  ],
  units: [
    { unit_id: 1, unit_name: "Piece", unit_code: "PCS", status: "active" },
    { unit_id: 2, unit_name: "Box", unit_code: "BOX", status: "active" },
  ],
  currencies: [{ currency_id: 1, currency_name: "Indian Rupee", currency_code: "INR", status: "active" }],
  taxes: [
    { tax_id: 5, tax_name: "GST 18%", status: "active" },
    { tax_id: 6, tax_name: "Dup Tax", status: "active" },
    { tax_id: 7, tax_name: "Dup Tax", status: "active" },
  ],
  items: [{ item_id: 100, item_code: "ITM00001", item_name: "Copper Wire" }],
};
const lookups = buildLookups(masters);
const ALL_KEYS = ITEM_COLUMNS.map((c) => c.key);

const row = (rowNumber, values) => ({ rowNumber, values: { item_name: "Widget", item_type: "Raw Material", unit_id: "PCS", conv_unit_id: "BOX", ...values } });
const messages = (errors) => errors.map((e) => `${e.row}|${e.column}|${e.message}`);

test("valid new row resolves names to ids and normalises values", () => {
  const { creates, updates, errors } = validateItemRows([
    row(2, {
      item_type: "  raw   material ", item_perent_category: "electrical", item_category: "Cables",
      hsn_code: "8544 49", sales_currency_id: "inr", sales_rate: "1,250.555", purchase_qty: 3.123456,
      tax_id: "gst 18%", status: "Inactive", item_description: "  Flexible   cable ",
    }),
  ], lookups, { presentKeys: ALL_KEYS });
  assert.deepEqual(errors, []);
  assert.equal(updates.length, 0);
  assert.deepEqual(
    { ...creates[0] },
    {
      rowNumber: 2, item_name: "Widget", item_type: 1, item_perent_category: 10, item_category: 11,
      hsn_code: "8544 49", item_description: "Flexible cable", unit_id: 1, conv_unit_id: 2, sales_currency_id: 1,
      sales_rate: 1250.56, purchase_qty: 3.1235, tax_id: 5, status: "inactive",
      item_specification: null, sales_qty: null, sales_convert_qty: null, sales_conv_rate: null,
      purchase_currency_id: null, purchase_convert_qty: null, purchase_rate: null, purchase_conv_rate: null,
    }
  );
});

test("sub category without category brings its parent", () => {
  const { creates, errors } = validateItemRows([row(2, { item_category: "Bolts" })], lookups, { presentKeys: ALL_KEYS });
  assert.deepEqual(errors, []);
  assert.equal(creates[0].item_perent_category, 20);
  assert.equal(creates[0].item_category, 21);
});

test("every invalid cell is reported with its row and column", () => {
  const { creates, errors } = validateItemRows([
    row(2, { item_name: "", item_type: "Old Type", unit_id: "KG", conv_unit_id: null }),
    row(3, { item_perent_category: "Electrical", item_category: "Bolts", sales_rate: "abc", sales_qty: -1, hsn_code: "12#AB", status: "maybe", tax_id: "Dup Tax" }),
    row(4, { item_name: "x".repeat(201), sales_currency_id: { error: "#REF!" } }),
  ], lookups, { presentKeys: ALL_KEYS });
  assert.equal(creates.length, 0);
  assert.deepEqual(messages(errors), [
    "2|Item Name|is required",
    "2|Conversion Unit|is required",
    "2|Item Type|Item type 'Old Type' is inactive",
    "2|Unit|Unit 'KG' was not found in the master",
    "3|HSN Code|may contain only letters, digits, spaces and . - /",
    "3|Sales Qty|cannot be negative",
    "3|Sales Rate|must be a number (got 'abc')",
    "3|Status|must be Active or Inactive",
    "3|Sub Category|Sub category 'Bolts' was not found under the selected Category",
    "3|Tax|Tax 'Dup Tax' matches more than one record; make the name unique in the master",
    "4|Item Name|must be at most 200 characters",
    "4|Sales Currency|contains a formula error (#REF!)",
  ]);
});

test("duplicate names in the file and in the system are rejected", () => {
  const { creates, errors } = validateItemRows([
    row(2, { item_name: "Bracket" }),
    row(3, { item_name: " bracket " }),
    row(4, { item_name: "COPPER WIRE" }),
  ], lookups, { presentKeys: ALL_KEYS });
  assert.equal(creates.length, 1);
  assert.deepEqual(messages(errors), [
    "3|Item Name|'bracket' is repeated in the file (first used on row 2)",
    "4|Item Name|An item named 'COPPER WIRE' already exists (code ITM00001)",
  ]);
});

test("item code updates the existing item, keeps its own name, and needs update permission", () => {
  const ok = validateItemRows([row(2, { item_code: "itm00001", item_name: "Copper Wire" })], lookups, { presentKeys: ALL_KEYS });
  assert.deepEqual(ok.errors, []);
  assert.equal(ok.updates[0].item_id, 100);
  assert.equal("item_code" in ok.creates, false);

  const denied = validateItemRows([row(2, { item_code: "ITM00001", item_name: "Copper Wire" })], lookups, { presentKeys: ALL_KEYS, canUpdate: false });
  assert.deepEqual(messages(denied.errors), ["2|Item Code|You do not have permission to update existing items"]);

  const unknown = validateItemRows([row(2, { item_code: "NOPE", item_name: "New" }), row(3, { item_code: "nope", item_name: "New 2" })], lookups, { presentKeys: ALL_KEYS });
  assert.match(unknown.errors[0].message, /No existing item has code 'NOPE'/);
  assert.match(unknown.errors.find((e) => e.row === 3).message, /repeated \(first used on row 2\)/);
});

test("cellToValue unwraps rich text, formulas and hyperlinks", () => {
  assert.equal(cellToValue({ richText: [{ text: "Cop" }, { text: "per" }] }), "Copper");
  assert.equal(cellToValue({ formula: "A1*2", result: 42 }), 42);
  assert.equal(cellToValue({ text: "PCS", hyperlink: "http://x" }), "PCS");
  assert.deepEqual(cellToValue({ error: "#N/A" }), { error: "#N/A" });
});

test("an exported workbook imports back as updates of the same items", async () => {
  const items = [{
    item_id: 100, item_code: "ITM00001", item_name: "Copper Wire", item_type: 1, item_perent_category: 10, item_category: 11,
    hsn_code: "854449", unit_id: 1, conv_unit_id: 2, sales_currency_id: 1, sales_rate: "125.50", tax_id: 5, status: "active",
  }];
  const buffer = await buildItemWorkbook({ items, masters });
  const parsed = await parseItemWorkbook(buffer);
  assert.equal(parsed.rows.length, 1);
  assert.deepEqual(parsed.unknownHeaders, []);
  const { creates, updates, errors } = validateItemRows(parsed.rows, lookups, { presentKeys: parsed.presentKeys });
  assert.deepEqual(errors, []);
  assert.equal(creates.length, 0);
  assert.equal(updates[0].item_id, 100);
  assert.equal(updates[0].item_category, 11);
  assert.equal(updates[0].sales_rate, 125.5);
  assert.equal(updates[0].tax_id, 5);
});

test("the template has the headers, dropdown lists and instructions but no item rows", async () => {
  const buffer = await buildItemWorkbook({ masters, template: true });
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(buffer);
  assert.deepEqual(wb.worksheets.map((s) => s.name), ["Items", "Lists", "Instructions"]);
  assert.equal(wb.getWorksheet("Items").getCell("B1").value, "Item Name *");
  assert.equal(wb.getWorksheet("Lists").getCell("A2").value, "Raw Material"); // inactive "Old Type" is not offered
  assert.equal(wb.getWorksheet("Lists").getCell("A3").value, null);
  await assert.rejects(parseItemWorkbook(buffer), { status: 400, message: /no item rows/ });
});

async function workbookWith(rows, headers = ["Item Name", "Item Type", "Unit", "Conversion Unit"]) {
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet("Items");
  ws.addRow(headers);
  for (const r of rows) ws.addRow(r);
  return Buffer.from(await wb.xlsx.writeBuffer());
}

test("parser rejects non-xlsx, missing headers and repeated columns; ignores blank rows and unknown columns", async () => {
  await assert.rejects(parseItemWorkbook(Buffer.from("name,type\nA,B"), { fileName: "items.txt" }), { status: 400, message: /Only Excel \(\.xlsx\) and CSV/ });
  await assert.rejects(parseItemWorkbook(Buffer.from([0x50, 0x4b, 0x03, 0x04, 1, 2, 3])), { status: 400, message: /could not be read/ });
  await assert.rejects(parseItemWorkbook(await workbookWith([["A"]], ["Item Name", "Unit"])), { status: 400, message: /missing.*Item Type, Conversion Unit/ });
  await assert.rejects(parseItemWorkbook(await workbookWith([["A"]], ["Item Name", "item name", "Item Type", "Unit", "Conversion Unit"])), { status: 400, message: /more than once/ });

  const parsed = await parseItemWorkbook(await workbookWith(
    [["Widget", "Raw Material", "PCS", "BOX", "x"], [], ["Gadget", "Raw Material", "PCS", "PCS", "y"]],
    ["Item Name *", "ITEM TYPE", "Unit", "Conversion Unit", "Colour"]
  ));
  assert.deepEqual(parsed.rows.map((r) => r.rowNumber), [2, 4]);
  assert.deepEqual(parsed.unknownHeaders, ["Colour"]);
  assert.equal(parsed.rows[1].values.item_name, "Gadget");
});

test("parser enforces the row limit", async () => {
  const rows = Array.from({ length: MAX_IMPORT_ROWS + 1 }, (_, i) => [`Item ${i}`, "Raw Material", "PCS", "PCS"]);
  await assert.rejects(parseItemWorkbook(await workbookWith(rows)), { status: 400, message: /more than 5000/ });
});

test("getNextSeriesBatch reserves consecutive codes in the caller's transaction", async () => {
  const calls = [];
  const client = {
    async query(sql, params) {
      calls.push([sql.replace(/\s+/g, " ").trim(), params]);
      if (/^SELECT/i.test(sql.trim())) return { rows: [{ sequence_id: 9, current_number: 41, prefix: "ITM", postfix: "", padding_length: 5 }] };
      if (/RETURNING prefix/.test(sql)) return { rows: [{ prefix: "ITM", postfix: "", padding_length: 5 }] };
      return { rows: [] };
    },
  };
  const codes = await getNextSeriesBatch(null, { documentTypeId: 3, companyId: 1, userId: 2, client }, 3);
  assert.deepEqual(codes, ["ITM00042", "ITM00043", "ITM00044"]);
  assert.deepEqual(calls.at(-1)[1], [2, 9]); // two more numbers after the first
  await assert.rejects(getNextSeriesBatch(null, { documentTypeId: 3, companyId: 1, userId: 2 }, 3), /requires opts.client/);
});

test("CSV parser handles quotes, embedded commas/newlines, CRLF and semicolon files", () => {
  assert.deepEqual(parseCsvText('a,b,c\r\n"x, y","say ""hi""","line1\nline2"\r\n'), [
    ["a", "b", "c"], ["x, y", 'say "hi"', "line1\nline2"],
  ]);
  assert.deepEqual(parseCsvText("Item Name;Unit\nBolt;PCS"), [["Item Name", "Unit"], ["Bolt", "PCS"]]);
  assert.deepEqual(parseCsvText("a\tb\n1\t2"), [["a", "b"], ["1", "2"]]);
  assert.throws(() => parseCsvText('a,b\n"open,1'), { status: 400, message: /never closed/ });
});

test("a CSV file imports through the same validation as .xlsx", async () => {
  const csv = "﻿Item Code,Item Name *,Item Type,Category,Sub Category,Unit,Conversion Unit,Sales Rate,HSN Code,Status\r\n"
    + ",\"Widget, large\",Raw Material,Electrical,Cables,PCS,BOX,\"1,250.50\",0085,Active\r\n"
    + ",,,,,,,,,\r\n"
    + "ITM00001,Copper Wire,Raw Material,,,PCS,PCS,10,,\r\n";
  const parsed = await parseItemWorkbook(Buffer.from(csv, "utf8"), { fileName: "Items.CSV" });
  assert.equal(parsed.format, "csv");
  assert.deepEqual(parsed.rows.map((r) => r.rowNumber), [2, 4]);
  const { creates, updates, errors } = validateItemRows(parsed.rows, lookups, { presentKeys: parsed.presentKeys });
  assert.deepEqual(errors, []);
  assert.equal(creates[0].item_name, "Widget, large");
  assert.equal(creates[0].hsn_code, "0085"); // leading zeros kept: CSV values stay text
  assert.equal(creates[0].sales_rate, 1250.5);
  assert.equal(creates[0].item_category, 11);
  assert.equal(updates[0].item_id, 100);
});

test("CSV saved by Excel in the Windows code page keeps accented names", async () => {
  const bytes = Buffer.from("Item Name,Item Type,Unit,Conversion Unit\r\nCaf\xe9 Bracket,Raw Material,PCS,PCS\r\n", "latin1");
  const parsed = await parseItemWorkbook(bytes, { fileName: "items.csv" });
  assert.equal(parsed.rows[0].values.item_name, "Café Bracket");
});

test("legacy .xls and binary data posing as .csv are refused with advice", async () => {
  const xls = Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1, 0, 0]);
  await assert.rejects(parseItemWorkbook(xls, { fileName: "items.xls" }), { status: 400, message: /97-2003 \(\.xls\)/ });
  await assert.rejects(parseItemWorkbook(Buffer.from([0x41, 0x00, 0x42]), { fileName: "items.csv" }), { status: 400, message: /binary data/ });
  await assert.rejects(parseItemWorkbook(Buffer.from("Item Name,Unit\nA,PCS"), { fileName: "items.csv" }), { status: 400, message: /missing.*Item Type, Conversion Unit/ });
});
