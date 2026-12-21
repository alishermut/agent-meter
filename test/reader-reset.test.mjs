import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { scanSources } from '../collector/lib/reader.mjs';
import { getFile, totals } from '../collector/lib/db.mjs';
import { tempDir, tempDb } from './helpers.mjs';

function parser(calls = []) {
  return { usesDb: false, initState: () => ({ mode: 'legacy' }),
    beginRead(file, state, ctx) {
      calls.push([ctx.fromStart, ctx.lineNo, ctx.byteOffset]);
      const hasNewFormat = [...ctx.peek()].some(line => line === 'turn\n');
      if (ctx.fromStart) state.mode = hasNewFormat ? 'turn' : 'legacy';
      else if (state.mode === 'legacy' && hasNewFormat) return { reset: true };
    }, parseLine(line, state, ctx) {
      if (state.mode === 'turn' && line !== 'turn') return [];
      return [{ id: `${ctx.identity}:${ctx.lineNo}`, ts_ms: 1791633600000, tool: 'test', account: '',
        model: state.mode, session_id: 'session', input: state.mode === 'turn' ? 2 : 1 }];
    }
  };
}
const source = (file, p) => ({ tool: 'test', files: [file], identityOf: file => file, parser: p });
const summary = db => totals(db, '2026-01-01', '2027-01-01');

test('beginRead reset requests remove old contributions and restart state, offsets and line indexes atomically', t => {
  const { db } = tempDb(t), file = path.join(tempDir(t), 'reset.jsonl'), calls = [];
  fs.writeFileSync(file, 'legacy\n');
  scanSources(db, [source(file, parser(calls))]);
  const id = getFile(db, file).id;
  fs.appendFileSync(file, 'turn\n');
  const stats = scanSources(db, [source(file, parser(calls))], { batchSize: 1 });
  assert.deepEqual(stats.errors, []);
  assert.deepEqual(calls, [[true, 0, 0], [false, 1, 7], [true, 0, 0]]);
  assert.equal(summary(db).records, 1);
  assert.equal(summary(db).input, 2);
  assert.equal(getFile(db, file).id, id);
  assert.equal(getFile(db, file).line_no, 2);
  assert.equal(getFile(db, file).offset, fs.statSync(file).size);
  assert.equal(JSON.parse(getFile(db, file).state_json).mode, 'turn');
  assert.equal(db.prepare('SELECT model FROM daily').get().model, 'turn');
  assert.equal(db.prepare('SELECT line_no FROM records').get().line_no, 1);
});

test('interruption during the first reset batch restores records, aggregates and the old checkpoint', t => {
  const { db } = tempDb(t), file = path.join(tempDir(t), 'interrupted.jsonl');
  fs.writeFileSync(file, 'legacy\n');
  scanSources(db, [source(file, parser())]);
  const before = getFile(db, file), values = summary(db);
  fs.appendFileSync(file, 'turn\n');
  const p = parser();
  p.parseLine = () => { throw new DOMException('interrupted reset', 'AbortError'); };
  assert.throws(() => scanSources(db, [source(file, p)]), /interrupted reset/);
  assert.deepEqual(getFile(db, file), before);
  assert.deepEqual(summary(db), values);
  assert.equal(db.prepare('SELECT model FROM records').get().model, 'legacy');
  scanSources(db, [source(file, parser())]);
  assert.equal(summary(db).input, 2);
});

test('repeated reset requests fail the file without committing or looping', t => {
  const { db } = tempDb(t), file = path.join(tempDir(t), 'loop.jsonl');
  fs.writeFileSync(file, 'line\n');
  const p = parser(); p.beginRead = () => ({ reset: true });
  const stats = scanSources(db, [source(file, p)]);
  assert.equal(stats.errors.length, 1);
  assert.match(stats.errors[0].message, /repeated file reset/);
  assert.equal(getFile(db, file), undefined);
  assert.equal(summary(db).records, 0);
});
