const compactNumber = new Intl.NumberFormat('en-US', { notation: 'compact', maximumSignificantDigits: 3 });
// Dashboard view helpers share one public module entry point.
export { Segmented } from './segmented.js';
const fullNumber = new Intl.NumberFormat('en-US');
export const compactTokens = value => compactNumber.format(value);
export const number = value => fullNumber.format(value);
export function freshTokens(tokens) {
  const units = ['', 'K', 'M', 'B', 'T'];
  let value = Number.isFinite(tokens) ? Math.max(0, Math.round(tokens)) : 0, unit = 0;
  while (value >= 1000 && unit < units.length - 1) { value /= 1000; unit++; }
  const digits = unit === 0 ? 0 : value < 10 ? 2 : 1;
  value = Number(new Intl.NumberFormat('en-US', { useGrouping: false, maximumFractionDigits: digits }).format(value));
  if (value >= 1000 && unit < units.length - 1) { value /= 1000; unit++; }
  return new Intl.NumberFormat('en-US', { minimumFractionDigits: unit > 0 && value < 10 ? 2 : 0,
    maximumFractionDigits: unit === 0 ? 0 : value < 10 ? 2 : 1 }).format(value) + units[unit];
}
export function splitTenths(input, output, cacheRead, cacheWrite) {
  const counts = [input, output, cacheRead, cacheWrite].map(value => Number.isFinite(value) && value > 0 ? value : 0);
  const scale = Math.max(...counts);
  if (!scale) return [0, 0, 0];
  const normalized = counts.map(value => value / scale);
  const parts = [normalized[2], normalized[3], normalized[0] + normalized[1]];
  const total = parts.reduce((sum, value) => sum + value, 0);
  const tenths = parts.map(value => Math.round(value / total * 1000));
  const largest = parts.reduce((best, value, index) => value > parts[best] ? index : best, 0);
  tenths[largest] += 1000 - tenths.reduce((sum, value) => sum + value, 0);
  return tenths;
}
export const splitPercentages = (input, output, cacheRead, cacheWrite) =>
  splitTenths(input, output, cacheRead, cacheWrite).map(value => (value / 10).toFixed(1) + '%');
export const share = (value, total) => (total > 0 ? value / total * 100 : 0).toFixed(1) + '%';
export function cacheHitRate(summary) {
  const read = summary.cacheRead ?? 0;
  const input = (summary.input ?? 0) + read + (summary.cacheWrite ?? 0);
  return { label: 'Cache hit rate', value: input > 0 ? share(read, input) : '\u2014',
    note: 'of input read from cache', title: number(read) + ' of ' + number(input) + ' input tokens read from cache' };
}
export function delta(current, previous) {
  if (!(previous > 0)) return '\u2014';
  const change = Math.round((current / previous - 1) * 100);
  return (change > 0 ? '+' : change < 0 ? '\u2212' : '') + Math.abs(change) + '%';
}
export function dateLabel(day, hour) {
  if (hour !== undefined) return String(hour).padStart(2, '0') + ':00';
  return new Date(day + 'T12:00:00').toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
}
export function startedLabel(ms) {
  const date = new Date(ms);
  return date.toLocaleDateString('en-GB', { day: 'numeric', month: 'short' }) + ', ' +
    date.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit', hour12: false });
}
export function prettyModel(model) {
  const match = /^claude-(opus|sonnet|fable)-(\d+)(?:-(\d+))?(.+)?/.exec(model);
  if (!match || match[4]) return model;
  return 'Claude ' + match[1][0].toUpperCase() + match[1].slice(1) + ' ' + match[2] + (match[3] ? '.' + match[3] : '');
}
export function canonicalRange(range) {
  const aliases = { today: 'today', '7d': '7d', week: '7d', '30d': '30d', month: '30d', last30: '30d' };
  return Object.hasOwn(aliases, range) ? aliases[range] : undefined;
}
export const rangeNote = range => ({ today: 'vs yesterday', '7d': 'vs previous 7 days', '30d': 'vs previous 30 days' })[canonicalRange(range)];
export const chartTitle = range => range === 'today' ? 'Tokens per hour, today' : 'Tokens per day, last ' + (range === '7d' ? 7 : 30) + ' days';
export function chartStep(maximum, month = false) {
  const steps = month ? [500, 1000, 1200, 1500, 2000] : [10, 20, 25, 50, 100, 200, 250, 500, 1000, 1200, 1500, 2000, 2500, 5000];
  let scale = 1e6;
  while (maximum > steps.at(-1) * scale * 3) scale *= 10;
  return steps.find(step => step * scale * 3 >= maximum) * scale;
}
export function chartLabel(row, range) {
  if (range === 'today') return dateLabel(row.day, row.hour);
  if (range === '7d') {
    const date = new Date(row.day + 'T12:00:00');
    return date.toLocaleDateString('en-US', { weekday: 'short' }) + ' ' + date.getDate();
  }
  return dateLabel(row.day);
}
export function deltaChip(current, previous, range) {
  const value = delta(current, previous);
  if (!(previous > 0)) return value;
  const arrow = current > previous ? '\u2191 ' : current < previous ? '\u2193 ' : '';
  return arrow + value.replace(/^[+\u2212]/, '') + ' ' + rangeNote(range) + (range === 'today' ? ' so far' : '');
}
export function heroFacts(summary, rows, range) {
  const hours = Math.max(0, summary.elapsedHours ?? 0), divisor = range === 'today' ? hours : range === '7d' ? 7 : 30;
  const averageDays = summary.month ? summary.days : divisor;
  const average = averageDays > 0 ? summary.tokens / averageDays : 0;
  const peak = rows.reduce((best, row) => row.tokens > (best?.tokens ?? 0) ? row : best, null);
  const peakLabel = !peak ? '\u2014' : range === 'today' ? dateLabel(peak.day, peak.hour)
    : range === '7d' ? new Date(peak.day + 'T12:00:00').toLocaleDateString('en-US', { weekday: 'short' }) : dateLabel(peak.day);
  const elapsed = new Intl.NumberFormat('en-US', { maximumFractionDigits: 1 }).format(hours);
  return [
    cacheHitRate(summary),
    { label: range === 'today' ? 'Per hour' : 'Per day', value: compactTokens(average), note: summary.month ? 'average over ' + summary.days + ' days' : 'average' + (range === 'today' ? ', ' + elapsed + ' h' : '') },
    { label: range === 'today' ? 'Busiest hour' : 'Busiest day', value: peakLabel, note: peak ? compactTokens(peak.tokens) + ' tokens' : '' }
  ];
}
export function validMonth(value) {
  return typeof value === 'string' && value.length === 7 && /^\d{4}-(0[1-9]|1[0-2])/.test(value) && !value.startsWith('0000');
}
export function monthLabel(month) {
  return new Date(month + '-15T12:00:00').toLocaleDateString('en-US', { month: 'long', year: 'numeric' });
}
export function monthDelta(summary) {
  if (summary.partial) return 'month so far';
  if (summary.firstMonth) return 'first month with data';
  const value = delta(summary.tokens, summary.previous.tokens);
  const arrow = summary.tokens > summary.previous.tokens ? '\u2191 ' : summary.tokens < summary.previous.tokens ? '\u2193 ' : '';
  return (summary.previous.tokens > 0 ? arrow + value.replace(/^[+\u2212]/, '') : value) + ' vs ' + summary.previous.label.split(' ')[0];
}
export function monthChartRows(summary, rows) {
  if (!summary.month || rows.length >= summary.calendarDays) return rows;
  const byDay = new Map(rows.map(row => [row.day, row]));
  return Array.from({ length: summary.calendarDays }, (_, index) => {
    const day = summary.month + '-' + String(index + 1).padStart(2, '0');
    return byDay.get(day) ?? { day, tokens: 0, records: 0, series: { claude: 0, claudeOther: 0, codex: 0, other: 0 } };
  });
}
export function selectedView(hash, savedView, savedRange, fallback = '30d') {
  const current = new URLSearchParams(String(hash || '').replace(/^#/, ''));
  const saved = new URLSearchParams(savedView || '');
  if (validMonth(current.get('month'))) return { month: current.get('month') };
  if (canonicalRange(current.get('range'))) return { range: canonicalRange(current.get('range')) };
  if (validMonth(saved.get('month'))) return { month: saved.get('month') };
  return { range: canonicalRange(saved.get('range')) || canonicalRange(savedRange) || fallback };
}
