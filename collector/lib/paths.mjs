import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export function dataDir(env = process.env) {
  return env.AIUM_DATA_DIR || path.join(
    env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'), 'AIUsageMetrics');
}
export const dbPath = env => path.join(dataDir(env), 'usage.db');
export const summaryPath = env => path.join(dataDir(env), 'summary.json');
export const configPath = env => path.join(dataDir(env), 'config.json');
export const lockPath = env => path.join(dataDir(env), 'collector.lock');
export const logPath = env => path.join(dataDir(env), 'collector.log');
export function ensureDataDir(env = process.env) {
  fs.mkdirSync(dataDir(env), { recursive: true });
  return dataDir(env);
}
