import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { zstdCompressSync } from 'node:zlib';
import { openDb, getFile, totals, upsertFile } from '../collector/lib/db.mjs';
import { scanSources, listFiles, acquireLock, releaseLock, heartbeatLock, lockStaleMs } from '../collector/lib/reader.mjs';
import { tempDir, tempDb } from './helpers.mjs';

const ts = new Date(2026, 9, 10, 12).getTime();
function parser(parse) {
  return {
    initState: () => ({ n: 0 }),
    parseLine(line, state, ctx) {
      state.n++;
      const data = parse ? parse(line, state, ctx) : JSON.parse(line);
      return [{ id: `${ctx.identity}:${ctx.lineNo}`, ts_ms: ts, tool: ctx.tool, model: 'test',
        session_id: ctx.identity, input: data.tokens, output: state.n }];
    }
  };
}
const source = (files, customParser = parser(), identity = 'session') => ({ tool: 'pi', files,
  identityOf: () => identity, parser: customParser });
const line = tokens => JSON.stringify({ tokens }) + '\n';
const allTotals = db => totals(db, '2026-01-01', '2027-01-01');

test('unchanged complete files are not opened; appends read only new bytes', t => {
  const { db } = tempDb(t);
  const file = path.join(tempDir(t), 'usage.jsonl');
  fs.writeFileSync(file, line(1));
  let stats = scanSources(db, [source([file])], { now: 12345 });
  assert.equal(stats.recordsUpserted, 1);
  assert.equal(stats.filesRead, 1);
  const firstSize = fs.statSync(file).size;
  const originalOpen = fs.openSync;
  let opens = 0;
  t.mock.method(fs, 'openSync', (input, ...args) => {
    if (input === file) opens++;
    return originalOpen(input, ...args);
  });
  stats = scanSources(db, [source([file])]);
  assert.equal(opens, 0);
  assert.equal(stats.filesSeen, 1);
  assert.equal(stats.filesSkipped, 1);
  assert.equal(stats.bytesRead, 0);
  fs.appendFileSync(file, line(2));
  const originalRead = fs.readSync;
  const positions = [];
  t.mock.method(fs, 'readSync', (fd, buffer, offset, length, position) => {
    positions.push(position);
    return originalRead(fd, buffer, offset, length, position);
  });
  stats = scanSources(db, [source([file])], { chunkSize: 4 });
  assert.equal(opens, 1);
  assert.ok(positions.every(position => position >= firstSize));
  assert.equal(stats.bytesRead, Buffer.byteLength(line(2)));
  assert.equal(stats.linesParsed, 1);
  assert.equal(allTotals(db).input, 3);
  assert.equal(getFile(db, file).offset, fs.statSync(file).size);
  assert.equal(getFile(db, file).line_no, 2);
});

test('partial tails, CRLF, tiny chunks and split UTF-8 preserve byte offsets and parser state', t => {
  const { db } = tempDb(t);
  const file = path.join(tempDir(t), 'unicode.jsonl');
  const first = Buffer.from('{"tokens":1,"text":"你好😀"}\r\n');
  const second = Buffer.from('{"tokens":2,"text":"😀中文"}\r\n');
  const split = second.indexOf(Buffer.from('😀')) + 2;
  fs.writeFileSync(file, Buffer.concat([first, second.subarray(0, split)]));
  const contexts = [];
  const p = parser((text, state, ctx) => { contexts.push({ ...ctx, text }); return JSON.parse(text); });
  let stats = scanSources(db, [source([file], p)], { chunkSize: 3 });
  assert.equal(stats.linesParsed, 1);
  assert.equal(getFile(db, file).offset, first.length);
  assert.equal(getFile(db, file).line_no, 1);
  assert.equal(contexts[0].text, first.subarray(0, first.length - 2).toString());
  assert.equal(contexts[0].byteOffset, 0);
  assert.equal(contexts[0].lineNo, 0);
  assert.equal(contexts[0].file, file);
  assert.equal(contexts[0].tool, 'pi');
  stats = scanSources(db, [source([file], p)], { chunkSize: 2 });
  assert.equal(stats.filesSkipped, 0);
  assert.equal(stats.linesParsed, 0);
  assert.equal(JSON.parse(getFile(db, file).state_json).n, 1);
  fs.appendFileSync(file, second.subarray(split));
  scanSources(db, [source([file], p)], { chunkSize: 2 });
  assert.equal(contexts[1].text, second.subarray(0, second.length - 2).toString());
  assert.equal(contexts[1].byteOffset, first.length);
  assert.equal(contexts[1].lineNo, 1);
  assert.equal(getFile(db, file).line_no, 2);
  assert.equal(JSON.parse(getFile(db, file).state_json).n, 2);
  assert.equal(allTotals(db).output, 3);
});

test('batch checkpoints commit records, watermark and state atomically; AbortError resumes like a clean run', t => {
  const { db } = tempDb(t);
  const { db: clean } = tempDb(t);
  const file = path.join(tempDir(t), 'crash.jsonl');
  const contents = Array.from({ length: 9 }, (_, i) => line(i + 1)).join('');
  fs.writeFileSync(file, contents);
  const crashing = parser((text, state, ctx) => {
    if (ctx.lineNo === 5) throw new DOMException('simulated crash', 'AbortError');
    return JSON.parse(text);
  });
  const progress = [];
  assert.throws(() => scanSources(db, [source([file], crashing)], { batchSize: 2, chunkSize: 7,
    onProgress(stats) {
      progress.push(stats.recordsUpserted);
      const row = getFile(db, file);
      assert.equal(row.line_no, allTotals(db).records);
      assert.equal(JSON.parse(row.state_json).n, row.line_no);
      assert.equal(db.isTransaction, false);
    }
  }), /simulated crash/);
  assert.deepEqual(progress, [2, 4]);
  assert.equal(allTotals(db).records, 4);
  assert.equal(getFile(db, file).offset, Buffer.byteLength(Array.from({ length: 4 }, (_, i) => line(i + 1)).join('')));
  assert.equal(JSON.parse(getFile(db, file).state_json).n, 4);
  scanSources(db, [source([file])], { batchSize: 2 });
  scanSources(clean, [source([file])]);
  assert.deepEqual(allTotals(db), allTotals(clean));
  assert.deepEqual(db.prepare('SELECT id,input,output,line_no FROM records ORDER BY id').all(),
    clean.prepare('SELECT id,input,output,line_no FROM records ORDER BY id').all());
  assert.equal(allTotals(db).records, 9);
});

test('progress callback interruptions stop after the committed batch', t => {
  const { db } = tempDb(t);
  const file = path.join(tempDir(t), 'progress.jsonl');
  fs.writeFileSync(file, line(1) + line(2) + line(3));
  assert.throws(() => scanSources(db, [source([file])], { batchSize: 1,
    onProgress() { throw new Error('interrupted'); } }), /interrupted/);
  assert.equal(allTotals(db).records, 1);
  scanSources(db, [source([file])]);
  assert.equal(allTotals(db).records, 3);
});

test('truncation deletes obsolete records and resets state; same-size rewrites are also reread', t => {
  const { db } = tempDb(t);
  const file = path.join(tempDir(t), 'truncate.jsonl');
  fs.writeFileSync(file, line(1) + line(2) + line(3));
  scanSources(db, [source([file])]);
  fs.writeFileSync(file, line(7));
  scanSources(db, [source([file])]);
  assert.equal(allTotals(db).records, 1);
  assert.equal(allTotals(db).input, 7);
  assert.equal(allTotals(db).output, 1);
  assert.equal(getFile(db, file).line_no, 1);
  fs.writeFileSync(file, line(9));
  const changed = new Date(fs.statSync(file).mtimeMs + 1000);
  fs.utimesSync(file, changed, changed);
  scanSources(db, [source([file])]);
  assert.equal(allTotals(db).input, 9);
});

test('a moved identity reuses the file row, including a move into a compressed archive', t => {
  const { db } = tempDb(t);
  const dir = tempDir(t);
  const old = path.join(dir, 'active.jsonl'), next = path.join(dir, 'archived.jsonl.zst');
  const contents = line(1) + line(2);
  fs.writeFileSync(old, contents);
  scanSources(db, [source([old])]);
  const id = getFile(db, old).id;
  fs.writeFileSync(next, zstdCompressSync(Buffer.from(contents)));
  fs.unlinkSync(old);
  scanSources(db, [source([next])]);
  assert.equal(getFile(db, next).id, id);
  assert.equal(getFile(db, old), undefined);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM files').get().n, 1);
  assert.equal(allTotals(db).records, 2);
  assert.equal(allTotals(db).input, 3);
  assert.ok(db.prepare('SELECT file_id FROM records').all().every(row => row.file_id === id));
});

test('copied identities keep one row per path but deterministic ids prevent double counting', t => {
  const { db } = tempDb(t);
  const dir = tempDir(t);
  const old = path.join(dir, 'original.jsonl'), copy = path.join(dir, 'copy.jsonl');
  fs.writeFileSync(old, line(1) + line(2));
  scanSources(db, [source([old])]);
  fs.copyFileSync(old, copy);
  scanSources(db, [source([old, copy])]);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM files').get().n, 2);
  assert.equal(allTotals(db).records, 2);
  assert.equal(allTotals(db).input, 3);
  assert.notEqual(getFile(db, old).id, getFile(db, copy).id);
});

test('missing paths not listed by sources are marked without removing history; existing paths remain', t => {
  const { db } = tempDb(t);
  const dir = tempDir(t);
  const removed = path.join(dir, 'removed.jsonl'), exists = path.join(dir, 'exists.jsonl');
  fs.writeFileSync(removed, line(1));
  fs.writeFileSync(exists, line(2));
  scanSources(db, [source([removed], parser(), 'removed'), source([exists], parser(), 'exists')]);
  fs.unlinkSync(removed);
  scanSources(db, []);
  assert.equal(getFile(db, removed).missing, 1);
  assert.equal(getFile(db, exists).missing, 0);
  assert.equal(allTotals(db).records, 2);
  upsertFile(db, { path: exists, missing: 1 });
  assert.equal(scanSources(db, [source([exists], parser(), 'exists')]).filesSkipped, 1);
  assert.equal(getFile(db, exists).missing, 0);
});

test('zstd files use compressed watermarks, process a single batch, skip unchanged and reprocess changed contents', t => {
  const { db } = tempDb(t);
  const file = path.join(tempDir(t), 'snapshot.jsonl.zst');
  fs.writeFileSync(file, zstdCompressSync(Buffer.from(line(1) + line(2) + line(3) + 'partial')));
  let commits = 0;
  const stats = scanSources(db, [source([file])], { batchSize: 1, onProgress() { commits++; } });
  assert.equal(commits, 1);
  // The closed snapshot's unterminated final line is a real (here invalid) line.
  assert.equal(stats.linesParsed, 4);
  assert.equal(stats.errors.length, 1);
  assert.match(stats.errors[0].message, /line 3:/);
  assert.equal(stats.bytesRead, fs.statSync(file).size);
  assert.equal(getFile(db, file).offset, fs.statSync(file).size);
  assert.equal(scanSources(db, [source([file])]).filesSkipped, 1);
  fs.writeFileSync(file, zstdCompressSync(Buffer.from(line(9))));
  scanSources(db, [source([file])]);
  assert.equal(allTotals(db).records, 1);
  assert.equal(allTotals(db).input, 9);
});

test('parser errors skip the line, restore mutated state and report its file/index; file errors do not stop others', t => {
  const { db } = tempDb(t);
  const dir = tempDir(t);
  const bad = path.join(dir, 'bad.zst'), absent = path.join(dir, 'absent.jsonl'), good = path.join(dir, 'good.jsonl');
  fs.writeFileSync(bad, 'not zstd');
  fs.writeFileSync(good, line(1) + 'invalid\n' + line(3));
  const stats = scanSources(db, [source([bad, absent, good])], { batchSize: 1 });
  assert.equal(stats.errors.length, 3);
  assert.equal(stats.errors[0].file, bad);
  assert.equal(stats.errors[1].file, absent);
  assert.equal(stats.errors[2].file, good);
  assert.match(stats.errors[2].message, /line 1:/);
  assert.equal(stats.filesSeen, 3);
  assert.equal(stats.filesRead, 2);
  assert.equal(stats.linesParsed, 3);
  assert.equal(stats.recordsUpserted, 2);
  assert.equal(getFile(db, good).offset, fs.statSync(good).size);
  assert.equal(getFile(db, good).line_no, 3);
  assert.equal(JSON.parse(getFile(db, good).state_json).n, 2);
  assert.equal(allTotals(db).output, 3);
  assert.ok(Number.isFinite(stats.ms) && stats.ms >= 0);
});

test('finishFile records and final state commit with the checkpoint', t => {
  const { db } = tempDb(t);
  const file = path.join(tempDir(t), 'finish.jsonl');
  fs.writeFileSync(file, line(1));
  const p = parser();
  p.finishFile = (state, ctx) => {
    state.finished = true;
    return [{ id: 'finish', ts_ms: ts, tool: ctx.tool, model: 'test', session_id: ctx.identity, input: state.n }];
  };
  const stats = scanSources(db, [source([file], p)]);
  assert.equal(stats.recordsUpserted, 2);
  assert.equal(JSON.parse(getFile(db, file).state_json).finished, true);
  assert.equal(db.prepare("SELECT line_no FROM records WHERE id='finish'").get().line_no, 1);
});

test('a plain-file read failure rolls back its uncommitted batch and scanning continues', t => {
  const { db } = tempDb(t);
  const dir = tempDir(t), bad = path.join(dir, 'unreadable.jsonl'), good = path.join(dir, 'good.jsonl');
  fs.writeFileSync(bad, line(1) + line(2));
  fs.writeFileSync(good, line(3));
  const originalOpen = fs.openSync, originalRead = fs.readSync;
  let badFd;
  t.mock.method(fs, 'openSync', (file, ...args) => {
    const fd = originalOpen(file, ...args);
    if (file === bad) badFd = fd;
    return fd;
  });
  t.mock.method(fs, 'readSync', (fd, ...args) => {
    if (fd === badFd) {
      badFd = undefined;
      throw Object.assign(new Error('simulated read failure'), { code: 'EIO' });
    }
    return originalRead(fd, ...args);
  });
  const stats = scanSources(db, [source([bad], parser(), 'bad'), source([good], parser(), 'good')]);
  assert.equal(stats.errors.length, 1);
  assert.equal(stats.errors[0].file, bad);
  assert.equal(getFile(db, bad), undefined, 'initial checkpoint must roll back with the failed read');
  assert.equal(allTotals(db).input, 3);
  assert.equal(stats.recordsUpserted, 1);
});

test('discovery is absolute, sorted, depth-limited and ignores unreadable folders and junction loops', t => {
  const dir = tempDir(t);
  fs.mkdirSync(path.join(dir, 'nested'));
  fs.mkdirSync(path.join(dir, 'blocked'));
  fs.writeFileSync(path.join(dir, 'z.jsonl'), '');
  fs.writeFileSync(path.join(dir, 'a.txt'), '');
  fs.writeFileSync(path.join(dir, 'nested', 'b.jsonl'), '');
  fs.writeFileSync(path.join(dir, 'blocked', 'hidden.jsonl'), '');
  fs.symlinkSync(dir, path.join(dir, 'nested', 'loop'), process.platform === 'win32' ? 'junction' : 'dir');
  const original = fs.readdirSync;
  t.mock.method(fs, 'readdirSync', (input, ...args) => {
    if (input === path.join(dir, 'blocked')) throw Object.assign(new Error('unreadable'), { code: 'EACCES' });
    return original(input, ...args);
  });
  const options = { match: name => name.endsWith('.jsonl') };
  assert.deepEqual(listFiles(dir, options), [path.join(dir, 'nested', 'b.jsonl'), path.join(dir, 'z.jsonl')].sort());
  assert.deepEqual(listFiles(dir, { ...options, maxDepth: 0 }), [path.join(dir, 'z.jsonl')]);
  assert.deepEqual(listFiles(path.join(dir, 'missing'), options), []);
});

test('20 MiB plain file reads correctly in 64 KiB chunks without whole-file reads', t => {
  const { db } = tempDb(t);
  const file = path.join(tempDir(t), 'large.jsonl');
  const block = Buffer.from('x'.repeat(10239) + '\n');
  const fd = fs.openSync(file, 'w');
  try { for (let i = 0; i < 2048; i++) fs.writeSync(fd, block); }
  finally { fs.closeSync(fd); }
  const original = fs.readFileSync;
  t.mock.method(fs, 'readFileSync', (input, ...args) => {
    assert.notEqual(input, file, 'plain source must not be read whole');
    assert.notEqual(typeof input, 'number', 'plain source fd must not be read whole');
    return original(input, ...args);
  });
  const stats = scanSources(db, [source([file], parser(text => {
    assert.equal(text.length, 10239);
    return { tokens: 1 };
  }))], { chunkSize: 64 * 1024, batchSize: 100 });
  assert.equal(stats.bytesRead, 20 * 1024 * 1024);
  assert.equal(stats.linesParsed, 2048);
  assert.equal(allTotals(db).records, 2048);
  assert.equal(allTotals(db).input, 2048);
});

test('oversized lines are bounded, reported and skipped without losing subsequent lines', t => {
  const { db } = tempDb(t);
  const file = path.join(tempDir(t), 'long.jsonl');
  fs.writeFileSync(file, 'x'.repeat(100) + '\n' + line(2));
  const stats = scanSources(db, [source([file])], { chunkSize: 7, maxLineBytes: 32 });
  assert.equal(stats.errors.length, 1);
  assert.match(stats.errors[0].message, /line 0: Line exceeds maxLineBytes/);
  assert.equal(stats.linesParsed, 2);
  assert.equal(allTotals(db).input, 2);
  assert.equal(getFile(db, file).line_no, 2);
});

test('lock acquisition is exclusive, handles dead/stale owners, and releases only our current ownership', t => {
  const file = path.join(tempDir(t), 'collector.lock');
  let lock = acquireLock(file);
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).pid, process.pid);
  assert.equal(acquireLock(file), null);
  assert.equal(lock.releaseLock(), true);
  assert.equal(releaseLock(lock), false);
  const now = Date.now();
  fs.writeFileSync(file, JSON.stringify({ pid: 2147483647, startedAt: now }));
  t.mock.method(process, 'kill', (pid, signal) => {
    assert.equal(signal, 0);
    if (pid !== process.pid) throw Object.assign(new Error('dead'), { code: 'ESRCH' });
  });
  lock = acquireLock(file);
  assert.ok(lock);
  assert.equal(releaseLock(lock), true);
  fs.writeFileSync(file, JSON.stringify({ pid: process.pid, startedAt: now }));
  assert.equal(acquireLock(file), null, 'a live owner with a fresh heartbeat keeps the lock');
  fs.writeFileSync(file, JSON.stringify({ pid: process.pid, startedAt: now - 3 * 3600000 }));
  const old = new Date(now - 3 * 3600000);
  fs.utimesSync(file, old, old);
  lock = acquireLock(file);
  assert.ok(lock, 'a lock without a heartbeat for longer than the threshold is taken over even with a live PID');
  fs.writeFileSync(file, JSON.stringify({ pid: process.pid + 1, startedAt: now }));
  assert.equal(releaseLock(lock), false);
  assert.ok(fs.existsSync(file));
  fs.writeFileSync(file, '{partial');
  assert.equal(acquireLock(file), null, 'do not steal a recent in-progress lock write');
  fs.utimesSync(file, old, old);
  lock = acquireLock(file);
  assert.ok(lock);
  assert.equal(releaseLock(lock), true);
  assert.ok(acquireLock(file));
  assert.equal(releaseLock(), true);
  assert.equal(releaseLock(), false);
});

test('reused PID with a stale heartbeat is taken over; a heartbeat keeps a long run alive', t => {
  const file = path.join(tempDir(t), 'collector.lock');
  const now = Date.now();
  const stamp = ms => { const d = new Date(now - ms); fs.utimesSync(file, d, d); };
  // After a reboot the old PID can belong to an unrelated live process (this one).
  fs.writeFileSync(file, JSON.stringify({ pid: process.pid, startedAt: now - 3600000 }));
  stamp(lockStaleMs + 60000);
  let lock = acquireLock(file, { now });
  assert.ok(lock, 'alive-looking PID but no heartbeat for longer than the threshold');
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).startedAt, now);
  // A heartbeat keeps even a long-running lock from being stolen.
  stamp(lockStaleMs + 60000);
  assert.equal(heartbeatLock(lock, new Date(now - 1000)), true);
  assert.equal(acquireLock(file, { now }), null);
  stamp(lockStaleMs + 60000);
  assert.equal(lock.heartbeat(), true);
  assert.ok(now - fs.statSync(file).mtimeMs < lockStaleMs);
  assert.equal(acquireLock(file), null);
  // A heartbeat never touches a lock that is no longer ours.
  fs.writeFileSync(file, JSON.stringify({ pid: process.pid + 1, startedAt: now }));
  stamp(lockStaleMs + 60000);
  const before = fs.statSync(file).mtimeMs;
  assert.equal(lock.heartbeat(), false);
  assert.equal(fs.statSync(file).mtimeMs, before);
  fs.unlinkSync(file);
  assert.equal(lock.heartbeat(), false);
});

test('EPERM owner is taken over only once its heartbeat is stale', t => {
  const file = path.join(tempDir(t), 'collector.lock');
  const now = Date.now();
  t.mock.method(process, 'kill', () => { throw Object.assign(new Error('denied'), { code: 'EPERM' }); });
  fs.writeFileSync(file, JSON.stringify({ pid: 4242, startedAt: now }));
  assert.equal(acquireLock(file, { now }), null, 'fresh heartbeat: EPERM owner is treated as alive');
  const old = new Date(now - lockStaleMs - 60000);
  fs.utimesSync(file, old, old);
  const lock = acquireLock(file, { now });
  assert.ok(lock, 'stale heartbeat: EPERM owner is taken over');
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).pid, process.pid);
  assert.equal(lock.releaseLock(), true);
});

test('a lock written before the last boot is stale even with a fresh mtime', t => {
  const file = path.join(tempDir(t), 'collector.lock');
  const now = Date.now();
  fs.writeFileSync(file, JSON.stringify({ pid: process.pid, startedAt: now - os.uptime() * 1000 - 3600000 }));
  const lock = acquireLock(file, { now });
  assert.ok(lock);
  assert.equal(lock.releaseLock(), true);
});

test('scanSources calls the heartbeat during the scan, throttled, and ignores its errors', t => {
  const { db } = tempDb(t);
  const dir = tempDir(t);
  const files = [1, 2, 3].map(n => { const f = path.join(dir, `f${n}.jsonl`); fs.writeFileSync(f, line(n)); return f; });
  let beats = 0;
  const stats = scanSources(db, [source(files, parser(), 'a')], { heartbeatMs: 0, heartbeat() { beats++; throw new Error('boom'); } });
  assert.deepEqual(stats.errors, []);
  assert.ok(beats >= 3);
  beats = 0;
  scanSources(db, [source([path.join(dir, 'f1.jsonl')])], { heartbeat() { beats++; } });
  assert.equal(beats, 0, 'default throttle suppresses beats within the first 30 seconds');
});

test('compressed snapshots keep an unterminated final line; plain files still wait for the newline', t => {
  const { db } = tempDb(t);
  const dir = tempDir(t);
  const zst = path.join(dir, 'tail.jsonl.zst'), plain = path.join(dir, 'tail.jsonl');
  fs.writeFileSync(zst, zstdCompressSync(Buffer.from(line(1) + line(2) + JSON.stringify({ tokens: 4 }))));
  let stats = scanSources(db, [source([zst], parser(), 'z')], { chunkSize: 5 });
  assert.deepEqual(stats.errors, []);
  assert.equal(stats.linesParsed, 3);
  assert.equal(allTotals(db).records, 3);
  assert.equal(allTotals(db).input, 7);
  assert.equal(getFile(db, zst).offset, fs.statSync(zst).size);
  assert.equal(getFile(db, zst).line_no, 3);
  fs.writeFileSync(plain, line(1) + JSON.stringify({ tokens: 4 }));
  stats = scanSources(db, [source([plain], parser(), 'p')]);
  assert.equal(stats.linesParsed, 1, 'a plain file\'s unterminated line is not consumed');
  assert.equal(getFile(db, plain).offset, Buffer.byteLength(line(1)));
  fs.appendFileSync(plain, '\n');
  assert.equal(scanSources(db, [source([plain], parser(), 'p')]).linesParsed, 1);
  // An oversized unterminated tail of a snapshot is reported, not silently dropped.
  const big = path.join(dir, 'big.jsonl.zst');
  fs.writeFileSync(big, zstdCompressSync(Buffer.from(line(1) + 'x'.repeat(100))));
  stats = scanSources(db, [source([big], parser(), 'b')], { chunkSize: 7, maxLineBytes: 32 });
  assert.equal(stats.linesParsed, 2);
  assert.equal(stats.errors.length, 1);
  assert.match(stats.errors[0].message, /line 1: Line exceeds maxLineBytes/);
});
