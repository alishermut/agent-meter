// Large, deterministic benchmark fixture. Never touches a user's data or logs.
import fs from 'node:fs';
import path from 'node:path';
import { openDb, localDay, rebuildAggregates, setMeta } from '../collector/lib/db.mjs';
import { ensureLocalDevice } from '../collector/lib/device.mjs';

export function createDashboardFixture(directory, { twoDevices = false, days = 200, recordsPerDay = 3000 } = {}) {
  const home = path.join(directory, 'home'), data = path.join(directory, 'data');
  fs.mkdirSync(home); fs.mkdirSync(data);
  const db = openDb(path.join(data, 'usage.db'));
  const today = new Date(); today.setHours(0, 0, 0, 0);
  try {
    ensureLocalDevice(db, { id: 'd-laptop', name: 'Laptop' });
    if (twoDevices) db.prepare('INSERT INTO devices(id,name,local,first_seen_ms,last_seen_ms,last_sync_ms,skew_ms) VALUES(?,?,0,?,?,?,?)')
      .run('d-desktop', 'Desktop', Date.now() - 86400000, Date.now(), Date.now() - 180000, 600000);
    db.prepare("UPDATE devices SET last_sync_ms=? WHERE id='d-laptop'").run(Date.now() - 60000);
    db.exec('BEGIN');
    const insert = db.prepare(`INSERT INTO records(id,ts_ms,day,tool,account,model,session_id,input,output,cache_read,cache_write_5m,device,rev)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`);
    const tools = ['claude', 'claude', 'claude', 'codex', 'grok', 'pi'];
    const accounts = ['claude-code', 'claude-acme', 'claude-globex', '', '', ''];
    for (let d = 0; d < days; d++) {
      const date = new Date(today); date.setDate(date.getDate() - d);
      const start = date.getTime(), day = localDay(start);
      for (let r = 0; r < recordsPerDay; r++) {
        // Five sessions a day, 600 calls each, two models per session.
        const s = d * 5 + Math.floor(r / Math.max(1, recordsPerDay / 5)), tool = s % tools.length;
        insert.run(String(d * 3000 + r), start + r * 28000, day, tools[tool], accounts[tool],
          tool < 3 ? (r % 2 ? 'claude-opus-5-5' : 'claude-sonnet-5-5') : 'fixture-model',
          'session-' + s, 100 + r % 100, 40, 250000 + s * 100, 500,
          twoDevices && s % 2 ? 'd-desktop' : 'd-laptop', d * recordsPerDay + r + 1);
      }
    }
    setMeta(db, 'next_rev', days * recordsPerDay + 1);
    rebuildAggregates(db);
    db.exec('COMMIT; PRAGMA wal_checkpoint(TRUNCATE);');
  } finally { db.close(); }
  return { home, data };
}
