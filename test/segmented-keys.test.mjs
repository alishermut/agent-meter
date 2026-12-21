import test from 'node:test';
import assert from 'node:assert/strict';
import { segmentKey } from '../dashboard/public/segmented.js';

test('shared segmented keyboard navigation wraps and supports both axes and endpoints', () => {
  assert.equal(segmentKey(0, 3, 'ArrowLeft'), 2); assert.equal(segmentKey(2, 3, 'ArrowRight'), 0);
  assert.equal(segmentKey(0, 4, 'ArrowUp'), 3); assert.equal(segmentKey(0, 4, 'ArrowDown'), 1);
  assert.equal(segmentKey(1, 4, 'Home'), 0); assert.equal(segmentKey(0, 4, 'End'), 3);
});
