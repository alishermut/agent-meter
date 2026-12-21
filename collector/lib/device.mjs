import { createHash, randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import os from 'node:os';
import { getMeta, setMeta, withTransaction, rebuildAggregates } from './db.mjs';

export function resolveDeviceId({ env = process.env, execFile = execFileSync } = {}) {
  let guid;
  try {
    const result = execFile('reg.exe', ['query', 'HKLM\\SOFTWARE\\Microsoft\\Cryptography', '/v', 'MachineGuid'],
      { encoding: 'utf8', windowsHide: true, timeout: 5000 });
    guid = /MachineGuid\s+REG_SZ\s+(\S+)/i.exec(String(result?.stdout ?? result))?.[1];
  } catch { /* Registry unavailable. Persist the generated identity instead. */ }
  return 'd-' + createHash('sha256').update(`aium-device\0${guid ?? randomUUID()}\0${(env.USERNAME ?? env.USER ?? '').toLowerCase()}`)
    .digest('hex').slice(0, 16);
}

export function ensureLocalDevice(db, { id, name = os.hostname(), now = Date.now() } = {}) {
  return withTransaction(db, () => {
    const stored = getMeta(db, 'device_id');
    id = stored ?? id;
    if (!id || typeof id !== 'string') throw new TypeError('A local device id is required');
    if (!stored) {
      setMeta(db, 'device_id', id);
      db.prepare("UPDATE records SET device=?,rev=rowid WHERE device=''").run(id);
      const highest = db.prepare('SELECT MAX(rev) AS n FROM (SELECT rev FROM records WHERE device=? UNION ALL SELECT rev FROM tombstones WHERE device=?)').get(id, id).n ?? 0;
      setMeta(db, 'next_rev', Math.max(highest + 1, Number(getMeta(db, 'next_rev') ?? 1)));
      rebuildAggregates(db, { recomputeDays: false }); // Only the device changed; days are already right.
    }
    db.prepare(`INSERT INTO devices(id,name,local,first_seen_ms,last_seen_ms,last_sync_ms,skew_ms)
      VALUES(?,?,1,?,?,NULL,0) ON CONFLICT(id) DO UPDATE SET name=excluded.name,local=1,last_seen_ms=excluded.last_seen_ms`)
      .run(id, name, now, now);
    return { id, name };
  });
}
