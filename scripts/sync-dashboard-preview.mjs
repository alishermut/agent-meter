import fs from 'node:fs';
import path from 'node:path';
import { createDashboardFixture } from './dashboard-fixture.mjs';
import { startDashboard } from '../dashboard/server.mjs';

const root = path.resolve('generated/screens/sync');
fs.mkdirSync(root, { recursive: true });
const fixture = fs.mkdtempSync(path.join(root, 'dashboard fixture '));
const { home, data } = createDashboardFixture(fixture, { twoDevices: true, days: 30, recordsPerDay: 120 });
fs.writeFileSync(path.join(data, 'config.json'), JSON.stringify({ deviceName: 'Laptop' }));
// Prevent the dashboard from collecting during a deterministic screenshot session.
fs.writeFileSync(path.join(data, 'collector.lock'), JSON.stringify({ pid: process.pid, startedAt: Date.now() }));
const app = await startDashboard({ env: { AIUM_DATA_DIR: data, AIUM_HOME: home }, port: Number(process.env.GAME_PORT ?? 0) });
fs.writeFileSync(path.join(root, 'dashboard-preview.json'), JSON.stringify({ data, port: app.port, pid: process.pid }));
console.log(`Fixture dashboard listening on 127.0.0.1:${app.port}; close stdin to stop.`);
let closed = false;
async function close() {
  if (closed) return; closed = true;
  await app.close();
  if (path.dirname(fixture) !== root) throw new Error('Unsafe preview cleanup');
  fs.rmSync(fixture, { recursive: true, force: true });
  fs.rmSync(path.join(root, 'dashboard-preview.json'), { force: true });
  process.stdin.pause();
}
process.on('SIGINT', close); process.on('SIGTERM', close);
process.stdin.on('end', close); process.stdin.on('close', close); process.stdin.resume();
