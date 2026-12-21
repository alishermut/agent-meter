import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { createRequire } from 'node:module';
import { getFile, upsertFile, upsertRecord, deleteRecordsForFile, markMissing, withTransaction } from './db.mjs';

let lineSavepointId = 0;
const require = createRequire(import.meta.url);
function* compressedChunks(...args) {
  // Node 24 can require an ESM synchronously. Do not load the worker bridge on
  // the overwhelmingly common run where every compressed snapshot is skipped.
  yield* require('./zstd.mjs').zstdChunks(...args);
}

// All APIs are synchronous. line_no is the next zero-based line index to read.
// AbortError from a parser cancels the scan, rolling back the current batch;
// ordinary parser errors skip one line and are returned in stats.errors.
// onProgress runs after each commit; throwing from it also cancels the scan.
export function scanSources(db, sources, options = {}) {
  const { now = Date.now, onProgress, heartbeat, heartbeatMs = 30000, chunkSize = 1024 * 1024, batchSize = 5000,
    maxLineBytes = Math.max(1024 * 1024, chunkSize * 8) } = options;
  for (const [name, value] of Object.entries({ chunkSize, batchSize, maxLineBytes })) {
    if (!Number.isSafeInteger(value) || value < 1) throw new RangeError(`${name} must be a positive integer`);
  }
  const started = performance.now();
  const timestamp = () => typeof now === 'function' ? now() : now;
  const stats = { filesSeen: 0, filesSkipped: 0, filesRead: 0, bytesRead: 0, linesParsed: 0,
    recordsUpserted: 0, errors: [], ms: 0 };
  const readBuffers = [], lineBuffers = [];
  const listed = new Set();
  // Watermarks are small; parser states can contain large unfinished turns.
  // Read those only for files that actually need parsing. Bound the metadata
  // cache too: thousands of long Windows paths otherwise grow V8's old heap.
  const checkpointBatch = 256;
  const checkpoints = db.prepare(`SELECT id,tool,path,identity,size,mtime_ms,offset,missing FROM files
    WHERE path IN (${Array(checkpointBatch).fill('?').join(',')})`);
  checkpoints.setReturnArrays(true);
  const identityLookup = db.prepare('SELECT * FROM files WHERE tool=? AND identity=? ORDER BY id');
  const report = (file, error, lineNo) => stats.errors.push({ file,
    message: `${lineNo === undefined ? '' : `line ${lineNo}: `}${error.message ?? String(error)}` });
  // Optional liveness callback (e.g. refreshing the lock file mtime). Throttled,
  // called between files, from the line loop and after every commit; errors in
  // it never affect the scan.
  let lastBeat = performance.now();
  const beat = (force = false) => {
    if (!heartbeat) return;
    const current = performance.now();
    if (!force && current - lastBeat < heartbeatMs) return;
    lastBeat = current;
    try { heartbeat(); } catch { /* Liveness is best effort. */ }
  };
  const progress = () => {
    beat();
    stats.ms = performance.now() - started;
    try { onProgress?.({ ...stats, errors: [...stats.errors] }); }
    catch (cause) { throw new DOMException(cause.message ?? String(cause), 'AbortError'); }
  };

  for (const source of sources) {
    for (let start = 0; start < source.files.length; start += checkpointBatch) {
      const batch = source.files.slice(start, start + checkpointBatch).map(input => {
        const normalized = path.isAbsolute(input) ? path.normalize(input) : path.resolve(input);
        return normalized === input ? input : normalized;
      });
      const files = new Map();
      for (const row of checkpoints.all(...batch, ...Array(checkpointBatch - batch.length).fill(null))) files.set(row[2], row);
      for (const file of batch) {
        listed.add(file);
        beat();
        const checkpoint = files.get(file);
        stats.filesSeen++;
        try {
          const stat = fs.statSync(file);
          if (!stat.isFile()) throw new Error('Not a regular file');
          const identity = source.identityOf(file);
          if (checkpoint && checkpoint[1] === source.tool && checkpoint[3] === identity
            && checkpoint[4] === stat.size && checkpoint[5] === stat.mtimeMs && checkpoint[6] === stat.size) {
            if (checkpoint[7]) upsertFile(db, { path: file, missing: 0, updated_at: timestamp() });
            stats.filesSkipped++;
            continue;
          }
          let row = checkpoint ? getFile(db, file) : undefined;
          let moved = false;
          if (!row) {
            row = identityLookup.all(source.tool, identity).find(candidate => !fs.existsSync(candidate.path));
            moved = Boolean(row);
          }
          const previousPath = row?.path;
          const sameIdentity = row && row.tool === source.tool && row.identity === identity;
          const compressed = file.toLowerCase().endsWith('.zst');
          const reset = !row || moved || !sameIdentity || compressed || stat.size < row.offset || stat.size < row.size
            || (stat.size === row.size && stat.mtimeMs !== row.mtime_ms);
          const discard = row && (!sameIdentity || (!moved && reset));
          let offset = reset ? 0 : row.offset;
          let lineNo = reset ? 0 : row.line_no;
          let state = reset || !row.state_json ? source.parser.initState(file) : JSON.parse(row.state_json);
          const fd = fs.openSync(file, 'r');
          stats.filesRead++;
          let lines;
          try {
            // A compressed snapshot is closed, so its unterminated final line is
            // complete; a live plain file must wait for the writer's newline.
            const readLines = start => completeLines(compressed ? compressedChunks(file, stat.size, chunkSize, stats)
              : readChunks(fd, start, stat.size, chunkSize, stats, readBuffers), start, maxLineBytes, lineBuffers, compressed);
            lines = readLines(offset);
            let done = false;
            let first = true;
            while (!done) {
              let written = 0;
              withTransaction(db, () => {
                if (first) {
                  if (moved) db.prepare('UPDATE files SET path=? WHERE id=?').run(file, row.id);
                  if (discard) deleteRecordsForFile(db, row.id);
                  row = upsertFile(db, { tool: source.tool, path: file, identity, offset, line_no: lineNo,
                    size: stat.size, mtime_ms: stat.mtimeMs, state_json: JSON.stringify(state), missing: 0, updated_at: timestamp() });
                  // Optional parser setup shares the first batch's transaction.
                  // peek() previews only complete lines from this read's snapshot,
                  // with original line endings, without consuming the main reader.
                  const beginRead = () => {
                    const startOffset = offset;
                    const peek = function* () {
                      for (const line of readLines(startOffset)) {
                        if (!line.oversized) yield line.text + (line.raw.at(-1) === 13 ? '\r\n' : '\n');
                      }
                    };
                    return source.parser.beginRead?.(file, state, { fromStart: offset === 0, peek, db,
                      identity, tool: source.tool, fileId: row.id, lineNo, byteOffset: offset, now: timestamp() });
                  };
                  // A parser changing formats may request one atomic reset. Its
                  // fresh state and a full-snapshot beginRead replace the old mode.
                  if (beginRead()?.reset === true) {
                    deleteRecordsForFile(db, row.id);
                    offset = 0;
                    lineNo = 0;
                    state = source.parser.initState(file);
                    row = upsertFile(db, { path: file, offset, line_no: lineNo, state_json: JSON.stringify(state) });
                    lines.return?.();
                    lines = readLines(0);
                    if (beginRead()?.reset === true) throw new Error('Parser requested a repeated file reset');
                  }
                  first = false;
                }
                let batchLines = 0;
                const context = () => ({ file, tool: source.tool, identity, fileId: row.id, lineNo, byteOffset: offset, db, now: timestamp() });
                const parse = (fn, args, ctx) => {
                  // States are JSON-serializable checkpoint data. Serializing is
                  // cheaper than structuredClone; reconstruct only after failure.
                  // An explicit false promises a parser cannot mutate then throw.
                  const capability = source.parser.mutatesStateOnError;
                  const needsSnapshot = typeof capability === 'function' ? capability.call(source.parser, ...args) !== false : capability !== false;
                  const previous = needsSnapshot ? JSON.stringify(state) : undefined;
                  const writes = source.parser.writesDbOnLine;
                  const needsSavepoint = source.parser.usesDb !== false
                    && (typeof writes !== 'function' || writes.call(source.parser, ...args) !== false);
                  let savepoint;
                  try {
                    // Keep protection for undeclared parsers, including ones
                    // retaining a DB handle from beginRead. Read-only parsers can
                    // explicitly opt out with usesDb:false or promise that a
                    // particular line is read-only via writesDbOnLine(line).
                    if (needsSavepoint) {
                      const name = `reader_line_${++lineSavepointId}`;
                      db.exec(`SAVEPOINT ${name}`);
                      savepoint = name;
                    }
                    const records = fn(...args, state, ctx);
                    if (!Array.isArray(records)) throw new TypeError('Parser must return an array of records');
                    if (savepoint) db.exec(`RELEASE ${savepoint}`);
                    return records;
                  } catch (error) {
                    if (savepoint) db.exec(`ROLLBACK TO ${savepoint}; RELEASE ${savepoint}`);
                    if (error.name === 'AbortError') throw error;
                    if (previous !== undefined) state = JSON.parse(previous);
                    report(file, error, ctx.lineNo);
                    return [];
                  }
                };
                const write = (records, index) => {
                  for (const record of records) {
                    upsertRecord(db, { ...record, file_id: row.id, line_no: index });
                    written++;
                  }
                };
                while (compressed || (written < batchSize && batchLines < batchSize)) {
                  const next = lines.next();
                  if (next.done) {
                    done = true;
                    if (source.parser.finishFile) {
                      write(parse(source.parser.finishFile.bind(source.parser), [], context()), lineNo);
                    }
                    // A compressed file is a closed snapshot. Its watermark uses
                    // compressed bytes; parser contexts use decompressed byte offsets.
                    if (compressed) offset = stat.size;
                    break;
                  }
                  const line = next.value;
                  if ((batchLines & 255) === 0) beat();
                  const ctx = context();
                  if (line.oversized) report(file, new Error(`Line exceeds maxLineBytes (${maxLineBytes})`), lineNo);
                  else write(parse(source.parser.parseLine.bind(source.parser), [line.text], ctx), lineNo);
                  stats.linesParsed++;
                  offset = line.end;
                  lineNo++;
                  batchLines++;
                }
                upsertFile(db, { path: file, offset, line_no: lineNo, size: stat.size, mtime_ms: stat.mtimeMs,
                  state_json: JSON.stringify(state), missing: 0, updated_at: timestamp() });
              });
              stats.recordsUpserted += written;
              // Refresh only committed metadata. Copies/repeated source paths in
              // this same scan must observe the newest watermark, including moves.
              if (moved) files.delete(previousPath);
              files.set(file, [row.id, source.tool, file, identity, stat.size, stat.mtimeMs, offset, 0]);
              progress();
            }
          } finally { try { lines?.return?.(); } finally { fs.closeSync(fd); } }
        } catch (error) {
          if (error.name === 'AbortError') throw error;
          report(file, error);
        }
      }
      files.clear();
      globalThis.gc?.();
    }
  }
  const missing = [];
  for (const row of db.prepare('SELECT id,path FROM files WHERE missing=0').iterate()) {
    if (!listed.has(row.path) && !fs.existsSync(row.path)) missing.push(row.id);
  }
  if (missing.length) markMissing(db, missing);
  stats.ms = performance.now() - started;
  return stats;
}

function* readChunks(fd, start, size, chunkSize, stats, pool) {
  if (start >= size) return;
  const capacity = Math.min(chunkSize, size - start);
  let buffer = pool.pop();
  if (!buffer || buffer.length < capacity) buffer = Buffer.allocUnsafe(capacity);
  let position = start;
  try {
    while (position < size) {
      const count = fs.readSync(fd, buffer, 0, Math.min(chunkSize, size - position), position);
      if (!count) throw new Error('File truncated while reading');
      stats.bytesRead += count;
      position += count;
      yield buffer.subarray(0, count);
    }
  } finally { if (!pool.length) pool.push(buffer); }
}

function* completeLines(chunks, start, maxLineBytes, pool, flushTail = false) {
  let pending;
  let length = 0;
  let position = start;
  let oversized = false;
  try {
    for (const chunk of chunks) {
      let cursor = 0;
      while (cursor < chunk.length) {
        const newline = chunk.indexOf(10, cursor);
        const end = newline < 0 ? chunk.length : newline;
        const count = end - cursor;
        position += count + (newline < 0 ? 0 : 1);
        // Borrow complete lines directly from the current chunk. The consumer
        // finishes before either the file buffer or shared zstd slot is reused.
        if (!length && !oversized && newline >= 0 && count <= maxLineBytes) {
          const bytes = chunk.subarray(cursor, end);
          const text = bytes.subarray(0, bytes.at(-1) === 13 ? bytes.length - 1 : bytes.length).toString('utf8');
          yield { text, raw: bytes, oversized: false, end: position };
          cursor = end + 1;
          continue;
        }
        const total = length + count;
        if (total > maxLineBytes) { oversized = true; pending = undefined; }
        else if (!oversized && count) {
          pending ??= pool.pop();
          if (!pending || pending.length < total) {
            const next = Buffer.allocUnsafe(Math.min(maxLineBytes, Math.max(total, pending ? pending.length * 2 : Math.min(65536, maxLineBytes))));
            if (length) pending.copy(next, 0, 0, length);
            pending = next;
          }
          chunk.copy(pending, length, cursor, end);
        }
        length = total;
        if (newline >= 0) {
          const bytes = oversized ? null : pending.subarray(0, length);
          const text = bytes ? bytes.subarray(0, bytes.at(-1) === 13 ? bytes.length - 1 : bytes.length).toString('utf8') : null;
          yield { text, raw: bytes, oversized, end: position };
          length = 0;
          oversized = false;
        }
        cursor = end + 1;
      }
    }
    // No newline means no consumed line, including incomplete UTF-8 bytes, unless
    // the stream is a closed snapshot whose last line simply lacks a newline.
    if (flushTail && length > 0) {
      const bytes = oversized ? null : pending.subarray(0, length);
      const text = bytes ? bytes.subarray(0, bytes.at(-1) === 13 ? bytes.length - 1 : bytes.length).toString('utf8') : null;
      yield { text, raw: bytes, oversized, end: position };
    }
  } finally { if (pending && !pool.length) pool.push(pending); }
}

export function listFiles(root, { match = () => true, maxDepth = Infinity } = {}) {
  const files = [];
  function visit(dir, depth) {
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); }
    catch { return; }
    for (const entry of entries) {
      const file = path.join(dir, entry.name);
      // Do not follow symlinks or junctions, so cycles cannot recurse forever.
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory() && depth < maxDepth) visit(file, depth + 1);
      else if (entry.isFile() && match(entry.name)) files.push(file);
    }
  }
  visit(path.resolve(root), 0);
  return files.sort();
}

// A collect normally takes seconds and a first backfill can take many minutes.
// The running collector refreshes the lock file's mtime (lock.heartbeat) while
// it works, so a lock whose mtime is older than this is abandoned no matter
// whether its PID looks alive (PIDs are reused after a reboot, and EPERM from
// kill(pid, 0) says nothing about who the process is).
export const lockStaleMs = 10 * 60 * 1000;
const bootSlackMs = 5 * 60 * 1000;
let lastLock;
// True while `contents`/`stat` describe a lock that a live collector still holds.
// Shared by acquireLock and lockIsActive so the two can never disagree.
function lockHeld(contents, stat, now, staleMs) {
  let owner;
  try { owner = JSON.parse(contents); } catch { /* A recent partial write remains locked. */ }
  // Stale: no heartbeat for staleMs, or the owner started before the last boot
  // (so it cannot be running; its PID may have been reused since).
  const bootMs = now - os.uptime() * 1000;
  const stale = now - stat.mtimeMs > staleMs
    || (Number.isFinite(owner?.startedAt) && owner.startedAt < bootMs - bootSlackMs);
  let alive = true;
  if (Number.isSafeInteger(owner?.pid) && owner.pid > 0) {
    try { process.kill(owner.pid, 0); }
    catch (error) { if (error.code === 'ESRCH') alive = false; }
  }
  return alive && !stale;
}
// Read-only check: does a fresh lock held by a live collector exist at `file`?
export function lockIsActive(file, { now = Date.now(), staleMs = lockStaleMs } = {}) {
  let contents, stat;
  try { contents = fs.readFileSync(file, 'utf8'); stat = fs.statSync(file); }
  catch { return false; }
  return lockHeld(contents, stat, now, staleMs);
}
export function acquireLock(file, { now = Date.now(), staleMs = lockStaleMs } = {}) {
  for (let attempt = 0; attempt < 3; attempt++) {
    let fd;
    const contents = JSON.stringify({ pid: process.pid, startedAt: now });
    try {
      fd = fs.openSync(file, 'wx');
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      let old, stat;
      try { old = fs.readFileSync(file, 'utf8'); stat = fs.statSync(file); }
      catch (readError) { if (readError.code === 'ENOENT') continue; throw readError; }
      if (lockHeld(old, stat, now, staleMs)) return null;
      try {
        if (fs.readFileSync(file, 'utf8') === old) fs.unlinkSync(file);
      } catch (error) { if (error.code !== 'ENOENT') throw error; }
      continue;
    }
    try { fs.writeFileSync(fd, contents); }
    finally { fs.closeSync(fd); }
    const lock = { path: file, pid: process.pid, startedAt: now, contents };
    lock.releaseLock = () => releaseLock(lock);
    lock.heartbeat = () => heartbeatLock(lock);
    lastLock = lock;
    return lock;
  }
  return null;
}

// Refresh the lock mtime so other runs see us as active. Only touches a lock
// file that still holds our own contents.
export function heartbeatLock(lock = lastLock, at = new Date()) {
  if (!lock) return false;
  try {
    if (fs.readFileSync(lock.path, 'utf8') !== lock.contents) return false;
    fs.utimesSync(lock.path, at, at);
    return true;
  } catch (error) {
    if (error.code === 'ENOENT') return false;
    throw error;
  }
}

// Prefer the returned handle (or handle.releaseLock()) to avoid an older handle
// releasing a newer acquisition by the same process. A path is also accepted.
export function releaseLock(lock = lastLock) {
  if (!lock) return false;
  const file = typeof lock === 'string' ? lock : lock.path;
  try {
    const contents = fs.readFileSync(file, 'utf8');
    const owner = JSON.parse(contents);
    if (owner.pid !== process.pid || (typeof lock !== 'string' && contents !== lock.contents)) return false;
    fs.unlinkSync(file);
    if (lastLock?.path === file && lastLock.contents === contents) lastLock = undefined;
    return true;
  } catch (error) {
    if (error.code === 'ENOENT' || error instanceof SyntaxError) return false;
    throw error;
  }
}
