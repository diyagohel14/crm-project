import test from "node:test";
import assert from "node:assert/strict";
import { stockKey, findReversalShortfalls } from "../controllers/procurementController.js";

test("stockKey normalises ids and treats a missing batch as 0", () => {
  assert.equal(stockKey("4", 2, null), "4:2:0");
  assert.equal(stockKey(4, "2", undefined), "4:2:0");
  assert.equal(stockKey(4, 2, "7"), "4:2:7");
  assert.notEqual(stockKey(4, 2, 7), stockKey(4, 2, null));
});

test("findReversalShortfalls allows a reversal fully covered by on-hand stock", () => {
  const balances = new Map([[stockKey(4, 2, null), 10], [stockKey(5, 2, 7), 3]]);
  const shortfalls = findReversalShortfalls([
    { item_id: 4, warehouse_id: 2, batch_id: null, quantity: "10.0000" },
    { item_id: 5, warehouse_id: 2, batch_id: 7, quantity: 3 },
  ], balances);
  assert.deepEqual(shortfalls, []);
});

test("findReversalShortfalls reports buckets that would go negative", () => {
  const balances = new Map([[stockKey(4, 2, null), 4]]);
  const shortfalls = findReversalShortfalls([
    { item_id: 4, warehouse_id: 2, batch_id: null, quantity: "6" },
    { item_id: 5, warehouse_id: 3, batch_id: 9, quantity: 1 },
  ], balances);
  assert.deepEqual(shortfalls, [
    { item_id: 4, warehouse_id: 2, batch_id: null, available: 4, required: 6 },
    { item_id: 5, warehouse_id: 3, batch_id: 9, available: 0, required: 1 },
  ]);
});
