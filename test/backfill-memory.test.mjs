import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { openDb } from '../collector/lib/db.mjs';
import { COLLECTOR_NODE_FLAGS } from '../collector/lib/launch.mjs';
import { tempDir, root } from './helpers.mjs';

// 1.3.1 crashed on the real laptop: the device backfill loaded all ~400k records into a 96 MB heap.
test('device backfill and day rebuild of 600k records stay within the collector heap limit', t => {
  const file = path.join(tempDir(t), 'usage.db');
  const db = openDb(file);
  try {
    db.exec(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<600000)
      INSERT INTO records(id,ts_ms,day,tool,account,model,session_id,input,output,cache_read,device,rev)
      SELECT printf('r%07d',i), 1793000000000+i*60000, '', 'claude', 'claude-code', 'claude-opus-5-5',
        printf('s%05d',i/50), 10, 20, 30, '', 0 FROM n;`);
  } finally { db.close(); }
  const url = name => JSON.stringify(pathToFileURL(path.join(root, 'collector', 'lib', name)).href);
  const script = `import { openDb, rebuildAggregates } from ${url('db.mjs')};
    import { ensureLocalDevice } from ${url('device.mjs')};
    const db = openDb(${JSON.stringify(file)});
    rebuildAggregates(db);
    ensureLocalDevice(db, { id: 'd-test', name: 'Laptop' });
    const blank = db.prepare("SELECT COUNT(*) AS n FROM records WHERE device='' OR day=''").get().n;
    const daily = db.prepare('SELECT SUM(records) AS n, SUM(input+output+cache_read) AS t FROM daily').get();
    db.close();
    console.log(JSON.stringify({ blank, daily, rssMb: process.resourceUsage().maxRSS / 1024 }));`;
  const result = spawnSync(process.execPath, [...COLLECTOR_NODE_FLAGS, '--input-type=module', '-e', script],
    { encoding: 'utf8', windowsHide: true, timeout: 120000 });
  assert.equal(result.status, 0, result.stderr.slice(0, 500));
  const out = JSON.parse(result.stdout.trim().split('\n').at(-1));
  assert.equal(out.blank, 0);
  assert.deepEqual({ ...out.daily }, { n: 600000, t: 600000 * 60 });
});
