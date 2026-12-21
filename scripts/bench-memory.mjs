import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { spawnSync } from 'node:child_process';
import { performance } from 'node:perf_hooks';
import assert from 'node:assert/strict';
import { createZstdCompress } from 'node:zlib';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';

const options = { case: 'backfill', files: 300, mib: 1536, zstdMib: 512, zstdFiles: 1, bigLines: 3, heap: 0, young: 0, label: '', profile: 0, rounds: 1 };
const caseIndex = process.argv.indexOf('--case');
if (caseIndex >= 0 && process.argv[caseIndex + 1] === 'no-change') Object.assign(options, { case: 'no-change', files: 7000, mib: 128, zstdMib: 64, zstdFiles: 200, bigLines: 0, rounds: 3 });
for (let i = 2; i < process.argv.length; i += 2) {
  const key = process.argv[i].slice(2), value = process.argv[i + 1];
  if (!Object.hasOwn(options, key) || value === undefined) throw new Error('Invalid benchmark arguments');
  options[key] = key === 'label' || key === 'case' ? value : Number(value);
}
assert.ok(['backfill', 'no-change'].includes(options.case));
for (const key of ['files', 'mib', 'zstdMib', 'zstdFiles', 'bigLines', 'heap', 'young', 'profile', 'rounds']) assert.ok(Number.isInteger(options[key]) && options[key] >= 0, `Invalid ${key}`);
assert.ok(options.rounds > 0);
assert.ok(options.files > 0 && options.mib > 0);
const root = fileURLToPath(new URL('../', import.meta.url));
const dir = fs.mkdtempSync(path.join(root, '.bench-memory-')), home = path.join(dir, 'home'), data = path.join(dir, 'data');
const now = new Date().toISOString();
let plainBytes = 0, compressedExpandedBytes = 0;
try {
  const projects = path.join(home, '.claude', 'projects');
  fs.mkdirSync(projects, { recursive: true });
  const org = JSON.stringify({ type: 'attachment', attachment: { type: 'credential_org', organizationUuid: 'aaaaaaaa-1111-2222-3333-444444444444' } }) + '\n';
  const padding = 'x'.repeat(1800), bigPadding = 'x'.repeat(20 * 1024 * 1024);
  for (let file = 0; file < options.files; file++) {
    const target = Math.ceil(options.mib * 1024 * 1024 / options.files), fd = fs.openSync(path.join(projects, `${file}.jsonl`), 'w');
    let written = Buffer.byteLength(org), index = 0;
    try {
      fs.writeSync(fd, org);
      while (written < target) {
        const line = index % 10 === 9 ? JSON.stringify({ timestamp: now, sessionId: `session-${file}`,
          message: { id: `${file}-${index}`, model: 'claude-opus-5-5', usage: { input_tokens: 100, output_tokens: 10 } }, padding }) + '\n'
          : JSON.stringify({ type: 'progress', padding }) + '\n';
        fs.writeSync(fd, line); written += Buffer.byteLength(line); index++;
      }
      if (file < options.bigLines) {
        const line = JSON.stringify({ type: 'progress', padding: bigPadding }) + '\n';
        fs.writeSync(fd, line); written += Buffer.byteLength(line);
      }
    } finally { fs.closeSync(fd); }
    plainBytes += written;
  }
  if (options.zstdMib) {
    const folder = path.join(home, '.codex', 'sessions', '2026', '10', '23');
    fs.mkdirSync(folder, { recursive: true });
    const line = Buffer.from(JSON.stringify({ type: 'progress', padding }) + '\n');
    const block = Buffer.alloc(line.length * 500);
    for (let i = 0; i < 500; i++) line.copy(block, i * line.length);
    assert.ok(options.zstdFiles > 0);
    const count = Math.ceil(options.zstdMib * 1024 * 1024 / options.zstdFiles / block.length);
    compressedExpandedBytes = block.length * count * options.zstdFiles;
    for (let file = 0; file < options.zstdFiles; file++) {
      await pipeline(Readable.from((function* () { for (let i = 0; i < count; i++) yield block; })()),
        createZstdCompress(), fs.createWriteStream(path.join(folder, `rollout-2026-10-23T12-00-00-${String(file).padStart(8, '0')}-1234-4321-abcd-123456789abc.jsonl.zst`)));
    }
  }
  const env = { ...process.env, AIUM_DATA_DIR: data, USERPROFILE: home, HOME: home,
    TEMP: dir, TMP: dir, CLAUDE_CONFIG_DIR: '', CODEX_HOME: '', GROK_HOME: '', PI_CODING_AGENT_DIR: '', AIUM_PROFILE_ZSTD: options.profile ? '1' : '' };
  // Optional temporary instrumentation measures actual filesystem and SQLite
  // work, including native statement preparation. It is outside timed fixtures.
  const profileFile = path.join(dir, 'profile.mjs');
  if (options.profile) fs.writeFileSync(profileFile, `
    import fs from 'node:fs';
    import { DatabaseSync } from 'node:sqlite';
    import { performance } from 'node:perf_hooks';
    const start = performance.now(), metrics = {}, samples = [];
    for (const name of ['statSync', 'existsSync', 'readdirSync']) {
      const original = fs[name];
      fs[name] = function(...args) {
        const at = performance.now();
        try { return original.apply(this, args); }
        finally { const m = metrics[name] ??= { calls: 0, ms: 0 }; m.calls++; m.ms += performance.now() - at;
          if (name === 'statSync' && m.calls % 1000 === 0) samples.push({ files: m.calls, maxRssMb: process.resourceUsage().maxRSS / 1024, ...process.memoryUsage() }); }
      };
    }
    const prepare = DatabaseSync.prototype.prepare;
    DatabaseSync.prototype.prepare = function(sql) {
      const at = performance.now();
      try { return prepare.call(this, sql); }
      finally { const m = metrics.prepare ??= { calls: 0, ms: 0 }; m.calls++; m.ms += performance.now() - at; }
    };
    process.on('exit', () => console.log(JSON.stringify({ profile: metrics, samples, memory: process.memoryUsage(), processMs: performance.now() - start })));
  `);
  const invoke = full => {
    const start = performance.now();
    const result = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', ...(options.heap ? [`--max-old-space-size=${options.heap}`] : []),
      ...(options.young ? [`--max-semi-space-size=${options.young}`] : []),
      ...(options.profile ? ['--import', pathToFileURL(profileFile).href] : []),
      path.join(root, 'collector', 'collector.mjs'), 'collect', ...(full ? ['--full'] : []), '--home', home, '--quiet'],
    { env, stdio: 'inherit', timeout: 300000 });
    if (result.error) throw result.error;
    assert.equal(result.status, 0, 'collector failed');
    const wallMs = performance.now() - start;
    const summary = JSON.parse(fs.readFileSync(path.join(data, 'summary.json'), 'utf8'));
    const lastRun = JSON.parse(fs.readFileSync(path.join(data, 'collector.log'), 'utf8').trimEnd().split('\n').at(-1));
    assert.deepEqual(lastRun.errors, [], 'collector file errors');
    return { wallMs: +wallMs.toFixed(1), maxRssMb: +summary.lastRun.maxRssMb.toFixed(1),
      filesSeen: lastRun.filesSeen, filesRead: lastRun.filesRead, filesSkipped: lastRun.filesSkipped, recordsUpserted: lastRun.recordsUpserted };
  };
  const full = invoke(true), incrementalRuns = Array.from({ length: options.rounds }, () => invoke(false));
  console.log(JSON.stringify({ label: options.label, case: options.case, plainMiB: +(plainBytes / 1048576).toFixed(1),
    compressedExpandedMiB: +(compressedExpandedBytes / 1048576).toFixed(1), full, incremental: incrementalRuns[0], incrementalRuns }));
} finally {
  assert.equal(path.dirname(dir), path.resolve(root));
  fs.rmSync(dir, { recursive: true, force: true });
}
