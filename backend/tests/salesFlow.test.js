import test from "node:test";
import assert from "node:assert/strict";
import { priceCalculation, documentTotals, recomputeStoredDocumentTotals } from "../services/commonService.js";

test("priceCalculation counts document-level taxes (no item link) in the header totals", () => {
  const result = priceCalculation(
    [{ quantity: 2, unit_rate: 100, tax_percent: 0 }],
    {
      taxDetails: [
        { invoice_item_index: 0, tax_id: 1, tax_type: "percentage", tax_percentage: 18 }, // 36 on the line
        { tax_id: 2, tax_type: "percentage", tax_percentage: 10, taxable_amount: 50 },     // 5, document level
        { tax_id: 3, tax_type: "fixed", tax_percentage: 7, taxable_amount: 100 },          // 7, document level
      ],
    }
  );

  assert.equal(result.items[0].tax_amount, 36);
  assert.equal(result.total_tax_amount, 48); // 36 + 5 + 7
  assert.equal(result.total_amount, 248);    // 200 + 48

  // header tax == line tax + every stored document-level tax row
  const docLevel = result.taxDetails.filter((t) => t.invoice_item_index === undefined);
  const stored = result.items[0].tax_amount + docLevel.reduce((s, t) => s + t.tax_amount, 0);
  assert.equal(result.total_tax_amount, stored);
});

test("priceCalculation validates document-level tax values too", () => {
  assert.throws(
    () => priceCalculation([{ quantity: 1, unit_rate: 10 }], {
      taxDetails: [{ tax_id: 2, tax_type: "percentage", tax_percentage: -5, taxable_amount: 10 }],
    }),
    /tax type or value is invalid/i
  );
});

test("priceCalculation without document-level taxes is unchanged", () => {
  const result = priceCalculation([{ quantity: 3, unit_rate: 20, tax_percent: 12 }], {});
  assert.equal(result.total_tax_amount, 7.2);
  assert.equal(result.total_amount, 67.2);
});

test("documentTotals matches priceCalculation for the same priced lines", () => {
  const payload = { shipping_charges: 10, round_off: -0.4, paid_amount: 50 };
  const priced = priceCalculation(
    [
      { quantity: 2, unit_rate: 100, discount_percent: 10, tax_percent: 18 },
      { quantity: 1, unit_rate: 50, tax_percent: 5 },
    ],
    payload
  );
  const totals = documentTotals(priced.items, [], payload);
  for (const key of ["subtotal_amount", "discount_value", "total_tax_amount", "shipping_charges",
    "round_off", "total_amount", "paid_amount", "balance_due"]) {
    assert.equal(totals[key], priced[key], key);
  }
});

test("documentTotals accepts stored numeric strings (pg DECIMAL) and document-level taxes", () => {
  const totals = documentTotals(
    [{ total_rate: "200.00", discount_flat: "20.00", tax_amount: "32.40" }],
    ["5.00"],
    { round_off: "0.60", shipping_charges: "0.00", paid_amount: "100.00" }
  );
  assert.equal(totals.subtotal_amount, 200);
  assert.equal(totals.total_tax_amount, 37.4);
  assert.equal(totals.total_amount, 218); // 200 - 20 + 37.4 + 0.6
  assert.equal(totals.balance_due, 118);
});

function fakeClient(responses) {
  const calls = [];
  return {
    calls,
    async query(sql, params) {
      calls.push({ sql, params });
      return responses[calls.length - 1] || { rows: [] };
    },
  };
}

test("recomputeStoredDocumentTotals rewrites the header from the remaining lines", async () => {
  const client = fakeClient([
    { rows: [{ round_off: "0.00", shipping_charges: "10.00", paid_amount: "20.00" }] },
    { rows: [{ total_rate: "50.00", discount_flat: "0.00", tax_amount: "2.50" }] },
    { rows: [{ tax_amount: "3.00" }] },
    { rows: [{ invoice_id: 9, total_amount: "65.50" }] },
  ]);
  const header = await recomputeStoredDocumentTotals(client, {
    headerTable: "tbl_invoice", headerIdColumn: "invoice_id", headerId: 9, companyId: 4,
    itemsTable: "tbl_invoice_items", taxTable: "tbl_invoice_tax_details", itemIdColumn: "invoice_item_id",
    hasPayment: true,
  });

  assert.equal(header.invoice_id, 9);
  assert.match(client.calls[2].sql, /invoice_item_id IS NULL/);
  const update = client.calls[3];
  assert.match(update.sql, /UPDATE tbl_invoice SET/);
  assert.match(update.sql, /balance_due = \$5/);
  // subtotal, discount, tax (2.5 + 3), total (50 + 5.5 + 10 shipping), balance (65.5 - 20), id, company
  assert.deepEqual(update.params, [50, 0, 5.5, 65.5, 45.5, 9, 4]);
});

test("recomputeStoredDocumentTotals skips payment columns for documents without them", async () => {
  const client = fakeClient([
    { rows: [{ round_off: null }] },
    { rows: [{ total_rate: "60.00", discount_flat: "0.00", tax_amount: "7.20" }] },
    { rows: [] },
    { rows: [{ quotation_id: 3 }] },
  ]);
  await recomputeStoredDocumentTotals(client, {
    headerTable: "tbl_quotation", headerIdColumn: "quotation_id", headerId: 3, companyId: 4,
    itemsTable: "tbl_quotation_items", taxTable: "tbl_quotation_tax_details", itemIdColumn: "quotation_item_id",
    hasPayment: false,
  });
  assert.doesNotMatch(client.calls[0].sql, /shipping_charges|paid_amount/);
  assert.doesNotMatch(client.calls[3].sql, /balance_due/);
  assert.deepEqual(client.calls[3].params, [60, 0, 7.2, 67.2, 3, 4]);
});
