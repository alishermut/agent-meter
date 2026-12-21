import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { createClaudeParser, discoverClaude } from '../collector/parsers/claude.mjs';
import { scanSources } from '../collector/lib/reader.mjs';
import { openDb, getFile, totals, byTool } from '../collector/lib/db.mjs';
import { loadPrices } from '../collector/lib/prices.mjs';
import { compareDatabases } from '../scripts/parity.mjs';
import { root, tempDir, tempDb } from './helpers.mjs';

const table = loadPrices({ overrides: {} });
const orgA = 'AAAAAAAA-1111-2222-3333-444444444444';
const orgB = 'BBBBBBBB-1111-2222-3333-444444444444';
const accounts = { [orgA]: 'claude-code', [orgB]: 'claude-acme' };
const ts = '2026-10-10T12:00:00Z';
const msg = (id, tokens = 1, extra = {}) => JSON.stringify({ timestamp: ts, sessionId: 's',
  message: { id, model: 'claude-opus-5-5', usage: { input_tokens: tokens } }, ...extra }) + '\n';
const credential = org => JSON.stringify({ type: 'attachment', attachment: { type: 'credential_org', organizationUuid: org } }) + '\n';
const summary = db => totals(db, '2026-01-01', '2027-01-01');
const hash = text => createHash('sha256').update(text).digest('hex').slice(0, 16);
function fileIn(t, name = 'session.jsonl', folder = '.claude') {
  const file = path.join(tempDir(t), folder, 'projects', 'project', name);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  return file;
}
function source(files, mapping = accounts, prices = table) {
  return { tool: 'claude', files, identityOf: file => path.resolve(file), parser: createClaudeParser({ table: prices, claudeAccounts: mapping }) };
}
function fixture(file, name) { fs.copyFileSync(path.join(root, 'test', 'fixtures', 'claude', name), file); }

test('basic Claude fixture: tokens, Opus 1h cost, synthetic filtering and unknown pricing', t => {
  const { db } = tempDb(t);
  const file = fileIn(t);
  fixture(file, 'basic.jsonl');
  const stats = scanSources(db, [source([file])]);
  assert.deepEqual(stats.errors, []);
  assert.equal(summary(db).records, 3);
  const record = db.prepare('SELECT * FROM records WHERE id=?').get(hash('claude-msg\0example'));
  assert.equal(record.ts_ms, Date.parse(ts));
  assert.equal(record.input, 1000);
  assert.equal(record.output, 2000);
  assert.equal(record.cache_read, 100000);
  assert.equal(record.cache_write_5m, 10000);
  assert.equal(record.cache_write_1h, 40000);
  assert.equal(record.bill_thinking, 1);
  assert.equal(record.cost_usd, 0.434);
  assert.equal(record.account, 'claude-code');
  assert.equal(record.session_id, 'parent-session');
  assert.equal(record.cost_source, 'pricing');
  const unknown = db.prepare("SELECT * FROM records WHERE cost_source='unknown'").all();
  assert.equal(unknown.length, 2);
  assert.ok(unknown.every(row => row.cost_usd === 0));
  assert.ok(unknown.some(row => row.model === 'unknown'));
});

test('Claude 1h splitting matches patched AIUsage formula on fixed-seed random usage', () => {
  const p = createClaudeParser({ table, claudeAccounts: {} });
  let seed = 12345;
  const random = max => { seed ^= seed << 13; seed ^= seed >>> 17; seed ^= seed << 5; return (seed >>> 0) % max; };
  for (const model of Object.keys(table).filter(key => key.startsWith('claude-'))) {
    const price = table[model];
    for (let i = 0; i < 100; i++) {
      const input = random(100000), output = random(100000), read = random(100000);
      const write = random(100000), h1 = random(write + 1), thinking = random(10000);
      const message = { model, usage: { input_tokens: input, output_tokens: output,
        cache_read_input_tokens: read, cache_creation_input_tokens: write,
        cache_creation: { ephemeral_1h_input_tokens: h1 }, thinking_tokens: thinking } };
      const [record] = p.parseLine(JSON.stringify({ timestamp: ts, message }), p.initState('session.jsonl'),
        { file: 'session.jsonl', identity: 'identity', lineNo: i });
      const reference = (input * price.input + output * price.output + read * (price.cacheRead ?? 0)
        + write * (price.cacheWrite5m ?? 0) + thinking * price.output
        + h1 * Math.max(0, 2 * price.input - (price.cacheWrite5m ?? price.input * 1.25))) / 1e6;
      assert.ok(Math.abs(record.cost_usd - reference) < 1e-10, model);
    }
  }
});

test('hour cache writes are clamped; message timestamps win; missing ids and sessions use deterministic fallbacks', () => {
  const p = createClaudeParser({ table, claudeAccounts: {} });
  const file = path.join('C:', 'logs', 'fallback.jsonl');
  const state = p.initState(file), ctx = { file, identity: file, lineNo: 7, now: 123 };
  let [record] = p.parseLine(JSON.stringify({ timestamp: ts, sessionId: '', message: {
    timestamp: 456, model: 'claude-opus-5-5', usage: { cache_creation_input_tokens: 2,
      cache_creation: { ephemeral_1h_input_tokens: 5 }, thinking_tokens: 3 } } }), state, ctx);
  assert.equal(record.ts_ms, 456);
  assert.equal(record.cache_write_5m, 0);
  assert.equal(record.cache_write_1h, 2);
  assert.equal(record.thinking, 3);
  assert.equal(record.cost_usd, (2 * 8 + 3 * 20) / 1e6);
  assert.equal(record.session_id, 'fallback');
  assert.equal(record.id, hash('claude-line\0' + file + '\0' + 7));
  [record] = p.parseLine('{"message":{"model":"claude-opus-5-5","usage":{}}}', state, ctx);
  assert.equal(record.ts_ms, 123);
  assert.deepEqual(p.parseLine('null', state, ctx), []);
  assert.deepEqual(p.parseLine('{"timestamp":"invalid","message":{"usage":{}}}', state, ctx), []);
  const override = createClaudeParser({ table: { unknown: { input: 100, output: 100 } }, claudeAccounts: {} });
  [record] = override.parseLine('{"timestamp":1,"message":{"usage":{"input_tokens":9}}}', override.initState(file), ctx);
  assert.equal(record.cost_usd, 0);
  assert.equal(record.cost_source, 'unknown');
});

test('duplicate message ids across files overwrite usage and subagents keep the parent session', t => {
  const { db } = tempDb(t);
  const file = fileIn(t, 'parent.jsonl'), subagent = path.join(path.dirname(file), 'subagents', 'child.jsonl');
  fs.mkdirSync(path.dirname(subagent));
  fs.writeFileSync(file, msg('shared', 1) + msg('parent', 2));
  fs.writeFileSync(subagent, msg('shared', 10) + msg('child', 3));
  scanSources(db, [source([file, subagent])]);
  assert.equal(summary(db).records, 3);
  assert.equal(summary(db).input, 15);
  assert.equal(summary(db).sessions, 1);
  assert.equal(db.prepare('SELECT input FROM records WHERE id=?').get(hash('claude-msg\0shared')).input, 10);
  assert.equal(db.prepare('SELECT file_id FROM records WHERE id=?').get(hash('claude-msg\0shared')).file_id, getFile(db, subagent).id);
});

test('records before the first org are re-tagged to it, supports switches, and persists the latest org on resume', t => {
  const { db } = tempDb(t);
  const file = fileIn(t);
  fixture(file, 'accounts.jsonl');
  scanSources(db, [source([file])], { batchSize: 1, chunkSize: 11 });
  assert.equal(db.prepare('SELECT account FROM records WHERE id=?').get(hash('claude-msg\0before-org')).account, 'claude-code');
  assert.equal(db.prepare('SELECT account FROM records WHERE id=?').get(hash('claude-msg\0after-switch')).account, 'claude-acme');
  assert.equal(JSON.parse(getFile(db, file).state_json).org, orgB);
  fs.appendFileSync(file, msg('after-resume', 4));
  scanSources(db, [source([file])]);
  assert.equal(db.prepare('SELECT account FROM records WHERE id=?').get(hash('claude-msg\0after-resume')).account, 'claude-acme');
});

test('first org in a later run re-tags only that file and fixes daily/session bookkeeping', t => {
  const { db } = tempDb(t);
  const file = fileIn(t), other = path.join(path.dirname(file), 'other.jsonl');
  fs.writeFileSync(file, msg('old', 1));
  fs.writeFileSync(other, msg('other', 2));
  scanSources(db, [source([file, other])]);
  assert.equal(JSON.parse(getFile(db, file).state_json).noOrgThrough, 0);
  fs.appendFileSync(file, msg('also-before', 3) + credential(orgB) + msg('after', 4));
  scanSources(db, [source([file])], { batchSize: 1 });
  const groups = byTool(db, '2026-01-01', '2027-01-01');
  assert.deepEqual(groups.map(row => [row.account, row.input, row.records, row.sessions]),
    [['claude-acme', 8, 3, 1], ['claude-code', 2, 1, 1]]);
  assert.equal(summary(db).input, 10);
  assert.equal(summary(db).sessions, 2);
  assert.equal(JSON.parse(getFile(db, file).state_json).noOrgThrough, undefined);
});

test('unknown orgs use lower-case prefixes; folder names, empty mappings and persistent folder memory match AIUsage', t => {
  const { db } = tempDb(t);
  const file = fileIn(t, 'org.jsonl', '.claude-Work_X'), other = path.join(path.dirname(file), 'no-org.jsonl');
  const unknown = 'ABCDEFAB-1111-2222-3333-444444444444';
  fs.writeFileSync(file, credential(unknown) + msg('unknown-org', 1));
  fs.writeFileSync(other, msg('no-org', 2));
  scanSources(db, [source([file])]);
  scanSources(db, [source([other])]);
  assert.ok(db.prepare('SELECT account FROM records').all().every(row => row.account === 'claude-org-abcdefab'));
  assert.equal(db.prepare('SELECT value FROM meta WHERE key=?').get('claude_folder_org:.claude-Work_X').value, unknown);
  const state = createClaudeParser({ table, claudeAccounts: {} }).initState(file);
  assert.deepEqual(state, { org: null, folderDefault: 'claude-work-x' });
  const empty = path.join(path.dirname(file), 'empty-map.jsonl');
  fs.writeFileSync(empty, credential(orgA) + msg('empty-map', 3));
  scanSources(db, [source([empty], {})]);
  assert.equal(db.prepare('SELECT account FROM records WHERE id=?').get(hash('claude-msg\0empty-map')).account, 'claude-work-x');
  assert.equal(db.prepare('SELECT value FROM meta WHERE key=?').get('claude_folder_org:.claude-Work_X').value, unknown, 'first org wins folder memory');
});

test('two incremental runs including a partial credential and partial usage equal a single full read', t => {
  const { db } = tempDb(t), { db: clean } = tempDb(t);
  const file = fileIn(t), other = fileIn(t);
  const before = msg('first', 1), org = credential(orgB), after = msg('second', 2);
  fs.writeFileSync(file, before + org.slice(0, -3));
  scanSources(db, [source([file])], { chunkSize: 5 });
  assert.equal(db.prepare('SELECT account FROM records').get().account, 'claude-code', 'partial attachment must not seed accounts');
  fs.appendFileSync(file, org.slice(-3) + after.slice(0, -5));
  scanSources(db, [source([file])], { chunkSize: 5 });
  assert.equal(summary(db).records, 1);
  assert.equal(db.prepare('SELECT account FROM records').get().account, 'claude-acme');
  fs.appendFileSync(file, after.slice(-5));
  scanSources(db, [source([file])], { chunkSize: 5 });
  fs.writeFileSync(other, before + org + after);
  scanSources(clean, [source([other])]);
  assert.deepEqual(summary(db), summary(clean));
  assert.equal(getFile(db, file).offset, fs.statSync(file).size);
});

test('discovery requires an explicit home, honors config override, includes account folders and subagents', t => {
  const home = tempDir(t);
  const primary = path.join(home, '.claude', 'projects');
  const custom = path.join(home, 'custom-config');
  const secondary = path.join(home, '.claude-work', 'projects');
  for (const dir of [primary, path.join(custom, 'projects', 'p', 'subagents'), secondary]) fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(primary, 'ignored.jsonl'), '');
  fs.writeFileSync(path.join(custom, 'projects', 'p', 'main.jsonl'), '');
  fs.writeFileSync(path.join(custom, 'projects', 'p', 'subagents', 'child.jsonl'), '');
  fs.writeFileSync(path.join(secondary, 'work.jsonl'), '');
  fs.writeFileSync(path.join(secondary, 'not-jsonl.txt'), '');
  fs.writeFileSync(path.join(home, '.claude-file'), '');
  const sources = discoverClaude({ home, env: { CLAUDE_CONFIG_DIR: custom }, config: { claudeAccounts: accounts }, table });
  const files = sources.flatMap(source => source.files);
  assert.equal(files.length, 3);
  assert.ok(!files.includes(path.join(primary, 'ignored.jsonl')));
  assert.ok(files.some(file => file.endsWith(path.join('subagents', 'child.jsonl'))));
  assert.ok(sources.every(source => source.tool === 'claude' && source.identityOf(source.files[0]) === source.files[0]));
  assert.equal(discoverClaude({ home, env: {}, config: {}, table }).flatMap(source => source.files).length, 2);
  assert.throws(() => discoverClaude({ env: {}, config: {}, table }), /explicit home/);
});

test('folder memory survives reopening the DB and late org re-tags more than one page of records', t => {
  const dir = tempDir(t), database = path.join(dir, 'usage.db');
  const file = path.join(dir, '.claude', 'projects', 'large.jsonl'), other = path.join(path.dirname(file), 'other.jsonl');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, Array.from({ length: 1005 }, (_, i) => msg(`page-${i}`)).join(''));
  let db = openDb(database);
  try {
    scanSources(db, [source([file])], { batchSize: 100 });
    fs.appendFileSync(file, credential(orgB));
    scanSources(db, [source([file])]);
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM records WHERE account='claude-acme'").get().n, 1005);
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM daily WHERE account='claude-code'").get().n, 0);
  } finally { db.close(); }
  db = openDb(database);
  try {
    fs.writeFileSync(other, msg('after-reopen'));
    scanSources(db, [source([other])]);
    assert.equal(db.prepare('SELECT account FROM records WHERE id=?').get(hash('claude-msg\0after-reopen')).account, 'claude-acme');
  } finally { db.close(); }
});

test('parsed Claude fixtures match a hand-written AIUsage reference through the parity harness', t => {
  const { db, file: database } = tempDb(t);
  const file = fileIn(t), switched = path.join(path.dirname(file), 'switches.jsonl');
  fixture(file, 'basic.jsonl');
  fixture(switched, 'accounts.jsonl');
  scanSources(db, [source([file, switched])]);
  const referenceFile = path.join(tempDir(t), 'reference.db');
  const reference = new DatabaseSync(referenceFile);
  try {
    reference.exec(`CREATE TABLE records(ts INTEGER,tool TEXT,session_id TEXT,input_tokens INTEGER,
      output_tokens INTEGER,cache_read_tokens INTEGER,cache_write_tokens INTEGER,thinking_tokens INTEGER,cost REAL)`);
    const insert = reference.prepare('INSERT INTO records VALUES(?,?,?,?,?,?,?,?,?)');
    insert.run(Date.parse(ts), 'claude-code', 'parent-session', 1000, 2000, 100000, 50000, 0, 0.434);
    insert.run(Date.parse(ts), 'claude-code', 'session', 3, 0, 0, 0, 0, 0);
    insert.run(Date.parse(ts), 'claude-code', 'session', 0, 4, 0, 0, 0, 0);
    insert.run(Date.parse(ts), 'claude-code', 'account-session', 1, 0, 0, 0, 0, 0.000004);
    insert.run(Date.parse('2026-10-10T12:01:00Z'), 'claude-code', 'account-session', 2, 0, 0, 0, 0, 0.000008);
    insert.run(Date.parse('2026-10-10T12:02:00Z'), 'claude-acme', 'account-session', 3, 0, 0, 0, 0, 0.000012);
  } finally { reference.close(); }
  const report = compareDatabases({ ours: database, ref: referenceFile, tool: 'claude', by: 'day' });
  assert.deepEqual(report.internalErrors, []);
  assert.equal(report.ok, true, JSON.stringify(report));
  assert.equal(report.rows.length, 2);
});

test('interruption after a late credential rolls back re-tags, folder memory and state together', t => {
  const { db } = tempDb(t), file = fileIn(t);
  fs.writeFileSync(file, msg('before-crash', 1));
  scanSources(db, [source([file])]);
  const previous = getFile(db, file), originalTotals = summary(db);
  fs.appendFileSync(file, credential(orgB) + msg('after-crash', 2));
  const interrupted = source([file]), parse = interrupted.parser.parseLine;
  interrupted.parser.parseLine = (line, state, ctx) => {
    const records = parse(line, state, ctx);
    if (ctx.lineNo === 1) throw new DOMException('interrupted after retag', 'AbortError');
    return records;
  };
  assert.throws(() => scanSources(db, [interrupted]), /interrupted after retag/);
  assert.deepEqual(getFile(db, file), previous);
  assert.deepEqual(summary(db), originalTotals);
  assert.equal(db.prepare('SELECT account FROM records').get().account, 'claude-code');
  assert.equal(db.prepare("SELECT value FROM meta WHERE key='claude_folder_org:.claude'").get(), undefined);
  scanSources(db, [source([file])]);
  assert.equal(summary(db).records, 2);
  assert.ok(db.prepare('SELECT account FROM records').all().every(row => row.account === 'claude-acme'));
});

test('default discovery loads our account mapping and price overrides from a temporary config', t => {
  const home = tempDir(t), { db } = tempDb(t), previous = process.env.AIUM_DATA_DIR;
  process.env.AIUM_DATA_DIR = path.join(home, 'data');
  t.after(() => { if (previous === undefined) delete process.env.AIUM_DATA_DIR; else process.env.AIUM_DATA_DIR = previous; });
  const file = path.join(home, '.claude', 'projects', 'configured.jsonl');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.mkdirSync(process.env.AIUM_DATA_DIR);
  fs.writeFileSync(path.join(process.env.AIUM_DATA_DIR, 'config.json'), JSON.stringify({
    claudeAccounts: { [orgB]: 'claude-custom' }, prices: { 'claude-opus-5-5': { input: 7 } }
  }));
  fs.writeFileSync(file, credential(orgB) + msg('configured', 1000000));
  scanSources(db, discoverClaude({ home, env: {} }));
  const record = db.prepare('SELECT * FROM records').get();
  assert.equal(record.account, 'claude-custom');
  assert.equal(record.cost_usd, 7);
});

test('a fresh Claude file is read exactly once (no first-org pre-scan) and still ends up with the first org on earlier records', t => {
  const { db } = tempDb(t);
  const file = fileIn(t);
  fs.writeFileSync(file, msg('early', 1) + 'not json at all\n' + msg('mid', 2) + credential(orgB) + msg('late', 3));
  const stats = scanSources(db, [source([file])], { batchSize: 1, chunkSize: 64 });
  assert.deepEqual(stats.errors, []);
  assert.equal(stats.bytesRead, fs.statSync(file).size);
  assert.deepEqual(db.prepare('SELECT account FROM records ORDER BY line_no').all().map(row => row.account),
    ['claude-acme', 'claude-acme', 'claude-acme']);
  const noOrg = fileIn(t, 'no-org.jsonl');
  fs.writeFileSync(noOrg, msg('plain', 1).repeat(1) + '{"type":"summary"}\n');
  assert.equal(scanSources(db, [source([noOrg])]).bytesRead, fs.statSync(noOrg).size);
});

test('lines without usage or credential_org are skipped without parsing, but \\u-escaped keys still parse', () => {
  const p = createClaudeParser({ table, claudeAccounts: {} });
  const state = p.initState('/h/.claude/projects/x/s.jsonl');
  const ctx = { file: '/h/.claude/projects/x/s.jsonl', identity: 'i', lineNo: 0, now: 1 };
  assert.deepEqual(p.parseLine('{"type":"user","message":{"content":"hi"}}', state, ctx), []);
  const escaped = '{"timestamp":"2026-10-10T12:00:00Z","message":{"id":"e","model":"claude-opus-5-5","us\\u0061ge":{"input_tokens":5}}}';
  assert.equal(p.parseLine(escaped, state, ctx)[0].input, 5);
  assert.equal(p.parseLine(msg('plain', 7).trim(), state, ctx)[0].input, 7);
});
