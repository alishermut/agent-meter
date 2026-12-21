import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createZstdCompress } from 'node:zlib';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { scanSources } from '../collector/lib/reader.mjs';
import { getFile } from '../collector/lib/db.mjs';
import { tempDir, tempDb } from './helpers.mjs';

async function compressedFile(t) {
  const file = path.join(tempDir(t), 'snapshot.jsonl.zst');
  const line = Buffer.from(JSON.stringify({ text: '你好😀' + 'x'.repeat(1010) }) + '\r\n');
  await pipeline(Readable.from((function* () { for (let i = 0; i < 16000; i++) yield line; })()),
    createZstdCompress(), fs.createWriteStream(file));
  return { file, lines: 16000, text: JSON.parse(line.toString('utf8')).text };
}
function source(file, parse) {
  return { tool: 'test', files: [file], identityOf: file => file, parser: { usesDb: false,
    initState: () => ({ count: 0 }), parseLine(line, state, ctx) { state.count++; parse?.(line, state, ctx); return []; } } };
}

test('streaming zstd parses split UTF-8/CRLF and commits one compressed watermark without whole-file reads', async t => {
  const { db } = tempDb(t), f = await compressedFile(t);
  const read = fs.readFileSync;
  t.mock.method(fs, 'readFileSync', (file, ...args) => {
    assert.notEqual(file, f.file, 'compressed source must use a stream');
    assert.notEqual(typeof file, 'number', 'compressed fd must not be read whole');
    return read(file, ...args);
  });
  let commits = 0;
  const stats = scanSources(db, [source(f.file, line => assert.equal(JSON.parse(line).text, f.text))],
    { chunkSize: 65536, batchSize: 1, onProgress() { commits++; } });
  assert.deepEqual(stats.errors, []);
  assert.equal(stats.linesParsed, f.lines);
  assert.equal(stats.bytesRead, fs.statSync(f.file).size);
  assert.equal(commits, 1);
  assert.equal(getFile(db, f.file).offset, fs.statSync(f.file).size);
  assert.equal(JSON.parse(getFile(db, f.file).state_json).count, f.lines);
});

test('an early compressed preview closes its stream and the main snapshot can still be read', async t => {
  const { db } = tempDb(t), f = await compressedFile(t), s = source(f.file);
  s.parser.beginRead = (file, state, ctx) => {
    for (const line of ctx.peek()) { assert.ok(line.includes('你好😀')); break; }
  };
  const stats = scanSources(db, [s], { chunkSize: 65536 });
  assert.deepEqual(stats.errors, []);
  assert.equal(stats.linesParsed, f.lines);
  assert.equal(getFile(db, f.file).offset, fs.statSync(f.file).size);
});

test('an interrupted compressed parse rolls back its snapshot and releases the producer for retry', async t => {
  const { db } = tempDb(t), f = await compressedFile(t);
  assert.throws(() => scanSources(db, [source(f.file, (line, state) => {
    if (state.count === 3) throw new DOMException('interrupted snapshot', 'AbortError');
  })]), /interrupted snapshot/);
  assert.equal(getFile(db, f.file), undefined);
  const stats = scanSources(db, [source(f.file)]);
  assert.deepEqual(stats.errors, []);
  assert.equal(stats.linesParsed, f.lines);
});
