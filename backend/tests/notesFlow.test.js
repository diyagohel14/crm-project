import test from 'node:test';
import assert from 'node:assert/strict';
import { assertSourceNotable } from '../controllers/documentNoteController.js';
import { assertProjectOpenForCostLogs } from '../controllers/manpowerController.js';

test('credit/debit notes reject draft and cancelled source documents', () => {
  for (const status of ['draft', 'cancelled', 'DRAFT']) {
    assert.throws(() => assertSourceNotable({ status }, 'Credit Note'), (err) => err.status === 400 && /status/.test(err.message));
  }
});

test('credit/debit notes accept posted source documents', () => {
  for (const status of ['approved', 'sent', 'partially_paid', 'paid', 'overdue', 'disputed']) {
    assert.doesNotThrow(() => assertSourceNotable({ status }, 'Debit Note'));
  }
});

test('cost logs are rejected on closed or cancelled projects', () => {
  for (const status of ['closed', 'cancelled']) {
    assert.throws(() => assertProjectOpenForCostLogs({ status }), (err) => err.status === 400 && err.message.includes(status));
  }
});

test('cost logs are allowed on open projects', () => {
  for (const status of ['planning', 'approved', 'in_progress', 'on_hold', 'delayed', 'completed']) {
    assert.doesNotThrow(() => assertProjectOpenForCostLogs({ status }));
  }
});
