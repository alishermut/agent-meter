import test from 'node:test';
import assert from 'node:assert/strict';
import { nextEnabledIndex, typeaheadMatch, dropdownPlacement } from '../dashboard/public/dropdown.js';

test('dropdown movement wraps in both directions and skips disabled options', () => {
  const options = [{ label: 'November' }, { label: 'October', disabled: true }, { label: 'September' }];
  assert.equal(nextEnabledIndex(options, -1), 0); assert.equal(nextEnabledIndex(options, -1, -1), 2);
  assert.equal(nextEnabledIndex(options, 0), 2); assert.equal(nextEnabledIndex(options, 2), 0);
  assert.equal(nextEnabledIndex(options, 0, -1), 2); assert.equal(nextEnabledIndex(options, 2, -1), 0);
  assert.equal(nextEnabledIndex([], 0), -1); assert.equal(nextEnabledIndex([{ disabled: true }], 0), -1);
  assert.equal(nextEnabledIndex([{ label: 'Only' }], 0), 0);
});

test('dropdown type-ahead matches prefixes, cycles repeated letters, handles accents and excludes disabled options', () => {
  const options = [{ label: 'November 2026' }, { label: 'September 2026', disabled: true }, { label: 'September 2025' }, { label: 'September 2024' }, { label: 'Été' }];
  assert.equal(typeaheadMatch(options, 'se'), 2); assert.equal(typeaheadMatch(options, 'SE', 2), 2);
  assert.equal(typeaheadMatch(options, 's', 2), 3); assert.equal(typeaheadMatch(options, 'ss', 3), 2);
  assert.equal(typeaheadMatch(options, 'ete'), 4); assert.equal(typeaheadMatch(options, 'missing'), -1);
  assert.equal(typeaheadMatch(options, ''), -1); assert.equal(typeaheadMatch([], 'se'), -1);
});

test('dropdown portal aligns right, flips upward, and clamps its width and height inside the viewport', () => {
  const viewport = { width: 1000, height: 800 }, size = { width: 300, height: 400 };
  assert.deepEqual(dropdownPlacement({ top: 100, bottom: 140, right: 900 }, size, viewport),
    { left: 600, top: 146, width: 300, maxHeight: 646, placement: 'below' });
  assert.deepEqual(dropdownPlacement({ top: 720, bottom: 760, right: 900 }, size, viewport),
    { left: 600, top: 314, width: 300, maxHeight: 706, placement: 'above' });
  const phone = dropdownPlacement({ top: 30, bottom: 70, right: 200 }, size, { width: 280, height: 300 });
  assert.equal(phone.left, 8); assert.equal(phone.width, 264); assert.equal(phone.maxHeight, 216);
  assert.ok(phone.top + phone.maxHeight <= 292);
});
