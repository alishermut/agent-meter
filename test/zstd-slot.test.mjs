import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { zstdCompressSync } from 'node:zlib';
import { scanSources } from '../collector/lib/reader.mjs';
import { tempDb, tempDir } from './helpers.mjs';

test('sequential compressed snapshots keep shared output allocations bounded and independent', t => {
  const { db } = tempDb(t), dir = tempDir(t), files = [], allocations = [];
  for (let i = 0; i < 64; i++) {
    const file = path.join(dir, `${i}.jsonl.zst`);
    fs.writeFileSync(file, zstdCompressSync(Buffer.from(`${i}:${'é'.repeat(200)}\n`)));
    files.push(file);
  }
  const Shared = globalThis.SharedArrayBuffer;
  t.mock.method(globalThis, 'SharedArrayBuffer', new Proxy(Shared, {
    construct(target, args) { allocations.push(args[0]); return Reflect.construct(target, args); }
  }));
  const parsed = [];
  const parser = { usesDb: false, mutatesStateOnError: false, initState: () => ({}),
    parseLine(line) { parsed.push(line); return []; } };
  const source = { tool: 'test', files, identityOf: file => file, parser };
  const stats = scanSources(db, [source], { chunkSize: 128 });
  assert.deepEqual(stats.errors, []);
  assert.equal(stats.filesRead, 64);
  assert.equal(stats.linesParsed, 64);
  assert.deepEqual(parsed, files.map((_, i) => `${i}:${'é'.repeat(200)}`));
  assert.ok(allocations.reduce((sum, bytes) => sum + bytes, 0) <= 2 * (128 + 64),
    'archive count must not multiply shared output memory');
  const again = scanSources(db, [source], { chunkSize: 128 });
  assert.equal(again.filesSkipped, 64);
  assert.equal(parsed.length, 64);
});
