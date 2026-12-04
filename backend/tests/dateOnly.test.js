import test from 'node:test';
import assert from 'node:assert/strict';
import { toDateOnly } from '../services/crmService.js';

test('toDateOnly keeps the calendar day of a pg DATE (local midnight)', () => {
  assert.equal(toDateOnly(new Date(2026, 11, 3)), '2026-12-03');
  assert.equal(toDateOnly(new Date(2026, 0, 1)), '2026-01-01');
  assert.equal(toDateOnly('2026-12-03'), '2026-12-03');
  assert.equal(toDateOnly(new Date('x')), null);
});
