import fs from 'node:fs';
import { createZstdDecompress } from 'node:zlib';
import { parentPort } from 'node:worker_threads';
let snapshots = 0;

parentPort.on('message', async ({ file, size, shared }) => {
const control = new Int32Array(shared, 0, 4), bytesRead = new Float64Array(shared, 32, 1);
const output = new Uint8Array(shared, 64);
let source, decoder;
function close(stream) {
  if (!stream || stream.closed) return Promise.resolve();
  return new Promise(resolve => { stream.once('close', resolve); stream.destroy(); });
}
function send(bytes, status = 1) {
  while (Atomics.load(control, 0) === 1 && !Atomics.load(control, 2)) Atomics.wait(control, 0, 1, 100);
  if (Atomics.load(control, 2)) throw new Error('Zstd read cancelled');
  output.set(bytes);
  Atomics.store(control, 1, bytes.length);
  Atomics.store(control, 0, status);
  Atomics.notify(control, 0);
}
try {
  if (size > 0) {
    source = fs.createReadStream(file, { highWaterMark: 65536, start: 0, end: size - 1 });
    decoder = createZstdDecompress({ chunkSize: 65536 });
    source.on('data', chunk => { bytesRead[0] += chunk.length; });
    source.on('error', error => decoder.destroy(error));
    source.pipe(decoder);
    for await (const chunk of decoder) {
      for (let offset = 0; offset < chunk.length; offset += output.length) send(chunk.subarray(offset, offset + output.length));
    }
  }
  while (Atomics.load(control, 0) === 1 && !Atomics.load(control, 2)) Atomics.wait(control, 0, 1, 100);
  if (!Atomics.load(control, 2)) Atomics.store(control, 0, 2);
} catch (error) {
  if (!Atomics.load(control, 2)) {
    try { send(Buffer.from(error.message).subarray(0, output.length), 3); }
    catch { /* The consumer may cancel while the error slot is being published. */ }
  }
} finally {
  // Do not lease the next snapshot until file handles and native decompressor
  // contexts really close. destroy() alone schedules that work asynchronously.
  await Promise.all([close(source), close(decoder)]);
  source = decoder = undefined;
  // Node 24's native zstd contexts can outlive close until their wrappers are
  // collected, without reporting their full native size as external memory.
  // The collect launcher exposes GC so each closed snapshot releases those
  // contexts deterministically instead of accumulating hundreds of windows.
  globalThis.gc?.();
  if (process.env.AIUM_PROFILE_ZSTD && ++snapshots % 32 === 0) console.error(JSON.stringify({ zstdSnapshots: snapshots, memory: process.memoryUsage() }));
  Atomics.store(control, 3, 1);
  Atomics.notify(control, 0);
  Atomics.notify(control, 3);
}
});
