import { localDay } from './db.mjs';

export function canonicalRange(range) {
  const aliases = { today: 'today', '7d': '7d', week: '7d', '30d': '30d', month: '30d', last30: '30d' };
  return Object.hasOwn(aliases, range) ? aliases[range] : undefined;
}

// Local calendar arithmetic keeps midnight boundaries correct across DST.
// Legacy summary keys are retained by callers, not used as calendar periods.
export function rollingWindow(range, now) {
  const canonical = canonicalRange(range);
  if (!canonical) throw new RangeError('Unknown range');
  const today = new Date(now);
  if (!Number.isFinite(today.getTime())) throw new RangeError('Invalid summary time');
  today.setHours(0, 0, 0, 0);
  const length = canonical === 'today' ? 1 : canonical === '7d' ? 7 : 30;
  const from = new Date(today), to = new Date(today);
  from.setDate(from.getDate() - length + 1); to.setDate(to.getDate() + 1);
  return { from: localDay(from.getTime()), to: localDay(to.getTime()), length,
    label: canonical === 'today' ? 'Today' : length + ' days' };
}
