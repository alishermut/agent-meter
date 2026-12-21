import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { performance } from 'node:perf_hooks';
import { openDb, getFile } from '../collector/lib/db.mjs';
import { scanSources } from '../collector/lib/reader.mjs';
import { loadPrices } from '../collector/lib/prices.mjs';
import { createClaudeParser } from '../collector/parsers/claude.mjs';

// Run before and after a reader change with the same arguments:
// node --disable-warning=ExperimentalWarning scripts/benchmark-reader.mjs --rounds 3
// This is a standalone benchmark, not part of the test suite. All generated data
// stays in a temporary directory inside the repository and is removed afterwards.
const options = { lines: 200000, rounds: 3, workload: 'both', label: '' };
for (let i = 2; i < process.argv.length; i += 2) {
  const key = process.argv[i].slice(2), value = process.argv[i + 1];
  if (!process.argv[i].startsWith('--') || !Object.hasOwn(options, key) || value === undefined) throw new Error('Invalid benchmark arguments');
  options[key] = key === 'lines' || key === 'rounds' ? Number(value) : value;
}
for (const key of ['lines', 'rounds']) assert.ok(Number.isSafeInteger(options[key]) && options[key] > 0, `Invalid ${key}`);
assert.ok(['reader', 'claude', 'both'].includes(options.workload), 'Invalid workload');
const root = fileURLToPath(new URL('../', import.meta.url));
const dir = fs.mkdtempSync(path.join(root, '.reader-benchmark-'));
const prices = loadPrices({ overrides: {} });
const file = path.join(dir, '.claude', 'projects', 'synthetic.jsonl');
let expectedRecords = 0, expectedOutput = 0;
try {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const fd = fs.openSync(file, 'w');
  try {
    let block = '';
    for (let i = 0; i < options.lines; i++) {
      let event;
      if (i === 0) event = { type: 'attachment', attachment: { type: 'credential_org', organizationUuid: 'aaaaaaaa-1111-2222-3333-444444444444' } };
      else if (i % 10 === 9) {
        const output = i % 7 + 1;
        event = { timestamp: '2026-10-10T12:00:00Z', sessionId: 'synthetic', message: {
          id: `synthetic-${i}`, model: 'claude-opus-5-5', usage: { input_tokens: 100, output_tokens: output } } };
        expectedRecords++;
        expectedOutput += output;
      } else event = { type: 'progress', timestamp: '2026-10-10T12:00:00Z', sequence: i };
      block += JSON.stringify(event) + '\n';
      if (i % 1000 === 999) { fs.writeSync(fd, block); block = ''; }
    }
    if (block) fs.writeSync(fd, block);
  } finally { fs.closeSync(fd); }
  const workloads = options.workload === 'both' ? ['reader', 'claude'] : [options.workload];
  for (const workload of workloads) {
    const elapsed = [];
    // An unmeasured run warms the implementation and the source file cache.
    for (let round = -1; round < options.rounds; round++) {
      const database = path.join(dir, `${workload}-${round}.db`);
      const db = openDb(database);
      try {
        const parser = workload === 'claude' ? createClaudeParser({ table: prices, claudeAccounts: {} }) : {
          usesDb: false,
          // JSON parsing can throw before changing state; the subsequent plain
          // counter increment and return cannot throw for this state shape.
          mutatesStateOnError: false,
          initState: () => ({ lines: 0 }),
          parseLine(line, state) { JSON.parse(line); state.lines++; return []; }
        };
        const start = performance.now();
        const stats = scanSources(db, [{ tool: 'claude', files: [file], identityOf: file => file, parser }]);
        const ms = performance.now() - start;
        assert.deepEqual(stats.errors, []);
        assert.equal(stats.linesParsed, options.lines);
        assert.equal(getFile(db, file).offset, fs.statSync(file).size);
        const stored = db.prepare('SELECT COUNT(*) AS records, COALESCE(SUM(output),0) AS output FROM records').get();
        assert.equal(stored.records, workload === 'claude' ? expectedRecords : 0);
        assert.equal(stored.output, workload === 'claude' ? expectedOutput : 0);
        if (workload === 'reader') assert.equal(JSON.parse(getFile(db, file).state_json).lines, options.lines);
        if (round >= 0) elapsed.push(ms);
      } finally { db.close(); }
      for (const suffix of ['', '-wal', '-shm']) fs.rmSync(database + suffix, { force: true });
    }
    const sorted = [...elapsed].sort((a, b) => a - b);
    const medianMs = sorted.length % 2 ? sorted[(sorted.length - 1) / 2] : (sorted[sorted.length / 2 - 1] + sorted[sorted.length / 2]) / 2;
    console.log(JSON.stringify({ label: options.label, workload, lines: options.lines, rounds: options.rounds,
      records: workload === 'claude' ? expectedRecords : 0, elapsedMs: elapsed.map(ms => +ms.toFixed(2)),
      medianMs: +medianMs.toFixed(2), linesPerSecond: Math.round(options.lines / medianMs * 1000) }));
  }
} finally {
  assert.equal(path.dirname(dir), path.resolve(root));
  fs.rmSync(dir, { recursive: true, force: true });
}
