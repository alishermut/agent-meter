import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { scanSources } from '../collector/lib/reader.mjs';
import { getFile } from '../collector/lib/db.mjs';
import { createClaudeParser } from '../collector/parsers/claude.mjs';
import { loadPrices } from '../collector/lib/prices.mjs';
import { tempDir, tempDb } from './helpers.mjs';

test('non-DB parsers avoid line savepoints while nested state changes still roll back on errors', t => {
  const { db } = tempDb(t), file = path.join(tempDir(t), 'state.jsonl');
  fs.writeFileSync(file, 'first\nbad\nlast\n');
  const exec = db.exec.bind(db), savepoints = [];
  t.mock.method(db, 'exec', sql => { if (sql.startsWith('SAVEPOINT reader_line_')) savepoints.push(sql); return exec(sql); });
  t.mock.method(globalThis, 'structuredClone', () => { throw new Error('state snapshots must not require structuredClone'); });
  const parser = { usesDb: false, mutatesStateOnError: true,
    initState: () => ({ lines: [], nested: { count: 0 }, present: true }),
    parseLine(line, state) {
      state.lines.push(line);
      state.nested.count++;
      if (line === 'bad') { delete state.present; throw new Error('bad line'); }
      assert.equal(state.present, true);
      return [];
    }
  };
  const stats = scanSources(db, [{ tool: 'test', files: [file], identityOf: file => file, parser }]);
  assert.equal(stats.errors.length, 1);
  assert.deepEqual(savepoints, []);
  assert.deepEqual(JSON.parse(getFile(db, file).state_json), { lines: ['first', 'last'], nested: { count: 2 }, present: true });
});

test('DB parser savepoints also protect writes through a retained handle and roll back state', t => {
  const { db } = tempDb(t), file = path.join(tempDir(t), 'database.jsonl');
  fs.writeFileSync(file, 'noop\nwrite\nbad\nnoop\n');
  const exec = db.exec.bind(db), savepoints = [];
  t.mock.method(db, 'exec', sql => { if (sql.startsWith('SAVEPOINT reader_line_')) savepoints.push(sql); return exec(sql); });
  let retainedDb;
  const parser = { usesDb: true, mutatesStateOnError: true, initState: () => ({ writes: 0 }),
    beginRead(file, state, ctx) { retainedDb = ctx.db; },
    parseLine(line, state, ctx) {
      if (line === 'noop') return [];
      state.writes++;
      retainedDb.prepare("INSERT OR REPLACE INTO meta(key,value) VALUES('performance-test',?)").run(line);
      if (line === 'bad') throw new Error('bad write');
      return [];
    }
  };
  const stats = scanSources(db, [{ tool: 'test', files: [file], identityOf: file => file, parser }]);
  assert.equal(stats.errors.length, 1);
  assert.equal(savepoints.length, 4, 'DB writers stay protected even without accessing ctx.db again');
  assert.equal(db.prepare("SELECT value FROM meta WHERE key='performance-test'").get().value, 'write');
  assert.deepEqual(JSON.parse(getFile(db, file).state_json), { writes: 1 });
});

test('Claude state snapshot classification stays conservative for Unicode-escaped message keys and org values', t => {
  const table = loadPrices({ overrides: {} });
  const cases = [
    JSON.stringify({ timestamp: 1, message: { id: 'escaped', model: 'claude-opus-5-5', usage: { output_tokens: 1 } } })
      .replace('"message"', '"mess\\u0061ge"'),
    JSON.stringify({ type: 'attachment', attachment: { type: 'credential_org', organizationUuid: 'aaaaaaaa-1111-2222-3333-444444444444' } })
      .replace('credential_org', 'credential_\\u006frg')
  ];
  for (const contents of cases) {
    const { db } = tempDb(t), file = path.join(tempDir(t), 'escaped.jsonl');
    fs.writeFileSync(file, contents + '\n');
    const parser = createClaudeParser({ table, claudeAccounts: {} }), parse = parser.parseLine;
    parser.parseLine = (line, state, ctx) => { parse(line, state, ctx); throw new Error('after mutation'); };
    const stats = scanSources(db, [{ tool: 'claude', files: [file], identityOf: file => file, parser }]);
    assert.equal(stats.errors.length, 1);
    const state = JSON.parse(getFile(db, file).state_json);
    assert.equal(state.org, null);
    assert.equal(state.noOrgThrough, undefined);
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM meta WHERE key LIKE 'claude_folder_org:%'").get().n, 0);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM records').get().n, 0);
  }
});

test('Claude completeness reads avoid line savepoints while org attachments remain protected', t => {
  const { db } = tempDb(t), file = path.join(tempDir(t), 'claude.jsonl');
  fs.writeFileSync(file, [
    JSON.stringify({ type: 'progress' }),
    JSON.stringify({ timestamp: 1, message: { id: 'lookup', model: 'claude-opus-5-5', usage: { output_tokens: 1 } } }),
    JSON.stringify({ type: 'attachment', attachment: { type: 'credential_org', organizationUuid: 'aaaaaaaa-1111-2222-3333-444444444444' } })
  ].join('\n') + '\n');
  const exec = db.exec.bind(db), savepoints = [];
  t.mock.method(db, 'exec', sql => { if (sql.startsWith('SAVEPOINT reader_line_')) savepoints.push(sql); return exec(sql); });
  const parser = createClaudeParser({ table: loadPrices({ overrides: {} }), claudeAccounts: {} });
  const stats = scanSources(db, [{ tool: 'claude', files: [file], identityOf: file => file, parser }]);
  assert.deepEqual(stats.errors, []);
  assert.equal(stats.recordsUpserted, 1);
  assert.equal(savepoints.length, 1);
});
