import test from 'node:test';
import assert from 'node:assert/strict';
import { runSimulation } from '../scripts/sync-sim.mjs';

test('two machines converge through offline collection, collisions, skew, authentication and hub restoration', async () => {
  const result = await runSimulation({ print: false });
  assert.equal(result.results.length, 8);
  assert.ok(result.throughput.batchRecordsPerSecond > 0);
});
