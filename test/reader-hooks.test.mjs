import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { scanSources } from '../collector/lib/reader.mjs';
import { getFile } from '../collector/lib/db.mjs';
import { tempDir, tempDb } from './helpers.mjs';

test('generic beginRead previews only complete snapshot lines, preserving UTF-8/CRLF without consuming offsets', t => {
  const { db } = tempDb(t), file = path.join(tempDir(t), 'preview.jsonl');
  fs.writeFileSync(file, '你好😀\r\nsecond\npartial');
  const calls = [], parsed = [];
  const parser = { initState: () => ({ count: 0 }), beginRead(file, state, ctx) {
    calls.push({ fromStart: ctx.fromStart, lineNo: ctx.lineNo, byteOffset: ctx.byteOffset, preview: [...ctx.peek()].join('') });
    assert.equal(ctx.db.isTransaction, true);
    state.previews = (state.previews ?? 0) + 1;
  }, parseLine(line, state, ctx) { parsed.push([line, ctx.lineNo, ctx.byteOffset]); state.count++; return []; } };
  const source = { tool: 'test', files: [file], identityOf: file => file, parser };
  scanSources(db, [source], { chunkSize: 2 });
  assert.deepEqual(calls[0], { fromStart: true, lineNo: 0, byteOffset: 0, preview: '你好😀\r\nsecond\n' });
  assert.deepEqual(parsed.map(row => row[0]), ['你好😀', 'second']);
  assert.equal(parsed[1][2], Buffer.byteLength('你好😀\r\n'));
  const offset = getFile(db, file).offset;
  fs.appendFileSync(file, '\n');
  scanSources(db, [source], { chunkSize: 3 });
  assert.deepEqual(calls[1], { fromStart: false, lineNo: 2, byteOffset: offset, preview: 'partial\n' });
  assert.equal(JSON.parse(getFile(db, file).state_json).previews, 2);
  scanSources(db, [source]);
  assert.equal(calls.length, 2, 'unchanged files do not run beginRead');
});

test('hook database effects roll back on failed first batch and failed parser lines roll back their side effects', t => {
  const { db } = tempDb(t), file = path.join(tempDir(t), 'rollback.jsonl');
  fs.writeFileSync(file, 'one\ntwo\n');
  const parser = { initState: () => ({}), beginRead(file, state, ctx) {
    ctx.db.prepare("INSERT INTO meta(key,value) VALUES('hook-test','pending')").run();
  }, parseLine() { throw new DOMException('stop', 'AbortError'); } };
  const source = { tool: 'test', files: [file], identityOf: file => file, parser };
  assert.throws(() => scanSources(db, [source]), /stop/);
  assert.equal(db.prepare("SELECT value FROM meta WHERE key='hook-test'").get(), undefined);
  assert.equal(getFile(db, file), undefined);
  parser.parseLine = (line, state, ctx) => {
    ctx.db.prepare("UPDATE meta SET value='should roll back' WHERE key='hook-test'").run();
    throw new Error('bad line');
  };
  const stats = scanSources(db, [source]);
  assert.equal(stats.errors.length, 2);
  assert.equal(db.prepare("SELECT value FROM meta WHERE key='hook-test'").get().value, 'pending');
});
