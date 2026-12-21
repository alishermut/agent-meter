import { Worker } from 'node:worker_threads';

let producer;
function leaseProducer() {
  const lease = producer && !producer.busy && !producer.dead ? producer : { busy: false, dead: false };
  if (!lease.worker) {
    lease.worker = new Worker(new URL('./zstd-worker.mjs', import.meta.url), {
      execArgv: ['--disable-warning=ExperimentalWarning'],
      // Keep stream bookkeeping small. The collector also exposes GC so native
      // contexts can be reclaimed at each snapshot boundary in this isolate.
      resourceLimits: { maxOldGenerationSizeMb: 16, maxYoungGenerationSizeMb: 1 }
    });
    lease.worker.on('error', () => { lease.dead = true; });
    lease.worker.unref();
    if (!producer || producer.dead) producer = lease;
  }
  lease.busy = true;
  return lease;
}

// A bounded producer bridges the public async zstd stream to the synchronous
// reader API. One shared output slot provides backpressure; no full compressed
// or expanded snapshot is retained. A cancelled preview also closes its stream.
export function* zstdChunks(file, size, chunkSize, stats) {
  const capacity = Math.min(chunkSize, 1024 * 1024);
  const lease = leaseProducer();
  // Reuse the slot as well as the worker. Shared buffers are not ordinary
  // external-memory GC pressure, so one allocation per archive can accumulate
  // hundreds of MiB while the synchronous consumer keeps the event loop busy.
  if (lease.shared?.byteLength !== 64 + capacity) lease.shared = new SharedArrayBuffer(64 + capacity);
  const shared = lease.shared;
  const control = new Int32Array(shared, 0, 4), bytesRead = new Float64Array(shared, 32, 1);
  control.fill(0);
  bytesRead[0] = 0;
  const output = Buffer.from(shared, 64, capacity);
  lease.worker.postMessage({ file, size, shared });
  try {
    while (true) {
      const deadline = Date.now() + 30000;
      while (Atomics.load(control, 0) === 0) {
        // Completion can be published between the loop condition and this
        // check. A finished producer with a ready terminal slot is successful.
        if (Atomics.load(control, 3) && Atomics.load(control, 0) === 0) throw new Error('Zstd producer ended unexpectedly');
        if (Date.now() > deadline) throw new Error('Zstd producer timed out');
        Atomics.wait(control, 0, 0, 100);
      }
      const status = Atomics.load(control, 0);
      if (status === 2) break;
      if (status === 3) throw new Error(output.subarray(0, Atomics.load(control, 1)).toString('utf8'));
      yield output.subarray(0, Atomics.load(control, 1));
      Atomics.store(control, 0, 0); Atomics.notify(control, 0);
    }
  } finally {
    Atomics.store(control, 2, 1); Atomics.notify(control, 0);
    const deadline = Date.now() + 5000;
    while (!Atomics.load(control, 3) && Date.now() < deadline) Atomics.wait(control, 3, 0, 50);
    stats.bytesRead += bytesRead[0];
    lease.busy = false;
    // Sequential snapshots reuse one isolate, avoiding per-file native heaps
    // accumulating while the synchronous collector cannot process exit events.
    if (!Atomics.load(control, 3) || lease !== producer) {
      lease.dead = true;
      void lease.worker.terminate();
    }
  }
}
