import os from 'node:os';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { dbPath } from '../collector/lib/paths.mjs';
import { localDay } from '../collector/lib/db.mjs';

const tools = new Set(['claude', 'codex', 'grok', 'pi']);
const fields = ['records', 'sessions', 'input', 'output', 'cacheRead', 'cacheWrite', 'thinking', 'tokens', 'cost'];
const sumFields = fields.filter(field => field !== 'sessions');
const defaults = () => ({ ours: dbPath(), ref: path.join(os.homedir(), '.aiusage', 'cache.db'),
  from: '2026-10-02', to: '2026-10-31', tool: 'all', by: 'total', json: false, all: false });

function midnight(day) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) throw new Error(`Invalid date: ${day}`);
  const [year, month, date] = day.split('-').map(Number);
  const result = new Date(0);
  result.setFullYear(year, month - 1, date);
  result.setHours(0, 0, 0, 0);
  if (localDay(result.getTime()) !== day) throw new Error(`Invalid date: ${day}`);
  return result.getTime();
}

export function parseArgs(args) {
  const options = defaults();
  const values = new Set(['ours', 'ref', 'from', 'to', 'tool', 'by']);
  for (let i = 0; i < args.length; i++) {
    const key = args[i].startsWith('--') ? args[i].slice(2) : '';
    if (key === 'json' || key === 'all') options[key] = true;
    else if (values.has(key)) {
      const value = args[++i];
      if (!value || value.startsWith('--')) throw new Error(`Missing value for --${key}`);
      options[key] = value;
    } else throw new Error(`Unknown argument: ${args[i]}`);
  }
  validate(options);
  return options;
}

function validate(options) {
  if (options.tool !== 'all' && !tools.has(options.tool)) throw new Error(`Invalid tool: ${options.tool}`);
  if (!['total', 'day'].includes(options.by)) throw new Error(`Invalid grouping: ${options.by}`);
  if (midnight(options.from) >= midnight(options.to)) throw new Error('--from must be before --to (exclusive)');
}

function metrics() {
  return Object.fromEntries(fields.map(field => [field, 0]));
}
function add(target, row) {
  target.records += row.records ?? 1;
  for (const field of ['input', 'output', 'cacheRead', 'cacheWrite', 'thinking', 'cost']) target[field] += row[field] ?? 0;
  target.tokens += (row.input ?? 0) + (row.output ?? 0) + (row.cacheRead ?? 0) + (row.cacheWrite ?? 0);
}
function groupKey(row, by) {
  return JSON.stringify(by === 'day' ? [row.tool, row.account, row.day] : [row.tool, row.account]);
}
function group(map, row, by) {
  const key = groupKey(row, by);
  if (!map.has(key)) map.set(key, { tool: row.tool, account: row.account,
    ...(by === 'day' ? { day: row.day } : {}), values: metrics(), sessions: new Set() });
  const entry = map.get(key);
  add(entry.values, row);
  entry.sessions.add(row.session_id);
  entry.values.sessions = entry.sessions.size;
}
const selected = (tool, filter) => tools.has(tool) && (filter === 'all' || tool === filter);
const dailyKey = row => JSON.stringify([row.day, row.tool, row.account, row.model]);
function addDaily(map, row) {
  const key = dailyKey(row);
  if (!map.has(key)) map.set(key, metrics());
  add(map.get(key), row);
}
function delta(ours, reference) {
  const result = {};
  for (const field of fields) {
    const value = (ours?.[field] ?? 0) - (reference?.[field] ?? 0);
    const denominator = reference?.[field] ?? 0;
    result[field] = { value, percent: denominator === 0 ? value === 0 ? 0 : null : value / Math.abs(denominator) * 100 };
  }
  return result;
}

function openReadOnly(file) {
  const absolute = path.resolve(file);
  const wal = `${absolute}-wal`, shm = `${absolute}-shm`;
  const hasWal = fs.existsSync(wal) && fs.statSync(wal).size > 0;
  // SQLite can create -wal/-shm even on a readOnly connection to a checkpointed
  // WAL database. immutable=1 prevents those writes, but must never be used when
  // a nonempty WAL contains committed data that still needs to be read.
  if (hasWal && !fs.existsSync(shm)) {
    throw new Error(`Cannot read WAL database without creating shared memory: ${absolute}. Use a checkpointed snapshot or an existing WAL/shared-memory pair.`);
  }
  if (!hasWal && fs.existsSync(`${absolute}-journal`)) {
    throw new Error(`Database has a rollback journal; provide a consistent snapshot: ${absolute}`);
  }
  const input = hasWal ? absolute : `${pathToFileURL(absolute).href}?immutable=1`;
  return new DatabaseSync(input, { readOnly: true });
}

// Both databases are opened read-only. In particular, the reference never goes
// through openDb, migrations, journal-mode changes, or any write statement.
// Exported for fixture-based verification without starting a child process.
export function compareDatabases(input) {
  const options = { ...defaults(), ...input };
  validate(options);
  const fromMs = midnight(options.from), toMs = midnight(options.to);
  const oursGroups = new Map(), refGroups = new Map(), expectedDaily = new Map(), actualDaily = new Map();
  const internalErrors = [];
  const oursDb = openReadOnly(options.ours);
  try {
    const refDb = openReadOnly(options.ref);
    try {
      // Stable snapshots on each side, even if a collector is running elsewhere.
      oursDb.exec('BEGIN');
      refDb.exec('BEGIN');
      for (const source of oursDb.prepare(`SELECT * FROM records WHERE ts_ms>=? AND ts_ms<?`).iterate(fromMs, toMs)) {
        if (!selected(source.tool, options.tool)) continue;
        const row = { ...source, day: localDay(source.ts_ms), cacheRead: source.cache_read,
          cacheWrite: source.cache_write_5m + source.cache_write_1h, cost: source.cost_usd };
        group(oursGroups, row, options.by);
        addDaily(expectedDaily, row);
        if (source.day !== row.day) internalErrors.push(`Record ${source.id}: stored day ${source.day} differs from local day ${row.day}`);
      }
      for (const source of oursDb.prepare('SELECT * FROM daily WHERE day>=? AND day<?').iterate(options.from, options.to)) {
        if (!selected(source.tool, options.tool)) continue;
        addDaily(actualDaily, { ...source, cacheRead: source.cache_read, cacheWrite: source.cache_write, cost: source.cost_usd });
      }
      for (const key of new Set([...expectedDaily.keys(), ...actualDaily.keys()])) {
        const expected = expectedDaily.get(key) ?? metrics();
        const actual = actualDaily.get(key) ?? metrics();
        for (const field of sumFields) {
          const difference = Math.abs(expected[field] - actual[field]);
          const tolerance = field === 'cost' ? 1e-8 + Math.abs(expected.cost) * 1e-10 : 0;
          if (difference > tolerance) internalErrors.push(`daily ${key} ${field}: records=${expected[field]}, daily=${actual[field]}`);
        }
      }
      for (const source of refDb.prepare('SELECT * FROM records WHERE ts>=? AND ts<?').iterate(fromMs, toMs)) {
        const isClaude = source.tool.startsWith('claude-');
        const tool = isClaude ? 'claude' : source.tool;
        if (!selected(tool, options.tool)) continue;
        group(refGroups, { day: localDay(source.ts), tool, account: isClaude ? source.tool : '',
          session_id: source.session_id, input: source.input_tokens, output: source.output_tokens,
          cacheRead: source.cache_read_tokens, cacheWrite: source.cache_write_tokens,
          thinking: source.thinking_tokens, cost: source.cost }, options.by);
      }
      oursDb.exec('COMMIT');
      refDb.exec('COMMIT');
    } finally { refDb.close(); }
  } finally { oursDb.close(); }
  const rows = [];
  for (const key of new Set([...oursGroups.keys(), ...refGroups.keys()])) {
    const ours = oursGroups.get(key), reference = refGroups.get(key), identity = ours ?? reference;
    const oursValues = ours?.values ?? null, referenceValues = reference?.values ?? null;
    const changes = delta(oursValues, referenceValues);
    const exact = fields.filter(field => field !== 'cost').every(field => changes[field].value === 0);
    const costMatches = referenceValues?.cost === 0 ? oursValues?.cost === 0
      : Math.abs(changes.cost.value) / Math.abs(referenceValues?.cost ?? 0) <= 0.001 + Number.EPSILON * 8;
    rows.push({ tool: identity.tool, account: identity.account, ...(identity.day ? { day: identity.day } : {}),
      ours: oursValues, reference: referenceValues, delta: changes,
      presence: ours && reference ? 'both' : ours ? 'ours-only' : 'reference-only',
      verdict: ours && reference && exact && costMatches ? 'OK' : 'DIFF' });
  }
  rows.sort((a, b) => a.tool.localeCompare(b.tool) || a.account.localeCompare(b.account) || (a.day ?? '').localeCompare(b.day ?? ''));
  return { from: options.from, to: options.to, tool: options.tool, by: options.by,
    ok: internalErrors.length === 0 && rows.every(row => row.verdict === 'OK'), rows, internalErrors };
}

const number = (value, cost = false) => new Intl.NumberFormat('en-US', {
  maximumFractionDigits: cost ? 6 : 0, minimumFractionDigits: cost ? 6 : 0
}).format(value);
function signed(value, cost = false) { return `${value >= 0 ? '+' : ''}${number(value, cost)}`; }

export function formatText(report) {
  const headings = ['Tool', 'Account', ...(report.by === 'day' ? ['Day'] : []), 'Verdict', 'Presence', ...fields];
  const cells = report.rows.map(row => [row.tool, row.account || '(default)', ...(report.by === 'day' ? [row.day] : []),
    row.verdict, row.presence, ...fields.map(field => {
      const change = row.delta[field], cost = field === 'cost';
      const percent = change.percent === null ? 'n/a' : `${change.percent >= 0 ? '+' : ''}${change.percent.toFixed(3)}%`;
      return `${row.ours ? number(row.ours[field], cost) : '-'} / ${row.reference ? number(row.reference[field], cost) : '-'} (${signed(change.value, cost)}, ${percent})`;
    })]);
  const widths = headings.map((label, i) => Math.max(label.length, ...cells.map(row => row[i].length)));
  const line = row => row.map((value, i) => value.padEnd(widths[i])).join('  ').trimEnd();
  return [`${report.from} to ${report.to} (exclusive), ${report.by}, ${report.ok ? 'OK' : 'DIFF'}`,
    'Values: ours / reference (signed delta, percent of reference)', line(headings),
    ...cells.map(line), ...(cells.length ? [] : ['(no rows to display)'])].join('\n');
}

export function main(args, { stdout = process.stdout, stderr = process.stderr } = {}) {
  let options;
  try {
    options = parseArgs(args);
    const report = compareDatabases(options);
    const displayed = options.by === 'day' && !options.all ? { ...report, rows: report.rows.filter(row => row.verdict !== 'OK') } : report;
    stdout.write(`${options.json ? JSON.stringify(displayed, null, 2) : formatText(displayed)}\n`);
    if (!options.json) for (const error of report.internalErrors) stderr.write(`INTERNAL ERROR: ${error}\n`);
    return report.ok ? 0 : 1;
  } catch (error) {
    if (options?.json) stdout.write(`${JSON.stringify({ ok: false, error: error.message })}\n`);
    else stderr.write(`${error.message}\n`);
    return 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  process.exitCode = main(process.argv.slice(2));
}
