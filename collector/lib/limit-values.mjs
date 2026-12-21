export const percent = value => typeof value === 'number' && Number.isFinite(value) ? Math.max(0, Math.min(100, value)) : null;
export function planLabel(value) {
  if (typeof value !== 'string') return '';
  const known = { max: 'Max', team: 'Team', pro: 'Pro', enterprise: 'Enterprise', prolite: 'Pro Lite', plus: 'Plus', business: 'Business' };
  // Codex names a company plan like "self_serve_business_prolite": drop the "self serve" prefix, name each part.
  const plain = value.toLowerCase().replace(/^self[_-]serve[_-]/, '');
  return known[plain] ?? plain.split(/[_-]+/).filter(Boolean).map(part => known[part] ?? part[0].toUpperCase() + part.slice(1)).join(' ');
}
export function claudeWindows(limits = {}) {
  return [['session', 'Session', 'five_hour'], ['weekly', 'Weekly', 'seven_day']].map(([kind, label, key]) => {
    const window = limits?.[key], reset = typeof window?.resets_at === 'string' ? Date.parse(window.resets_at) : NaN;
    return { kind, label, usedPercent: percent(window?.utilization), resetsAtMs: Number.isFinite(reset) ? reset : null };
  });
}
export function grokPlanLabel(value) {
  if (typeof value !== 'string') return '';
  return value === value.toLowerCase() ? value.replace(/\b\w/g, c => c.toUpperCase()) : value;
}
export function grokWindows(config = {}) {
  const period = config?.currentPeriod;
  const date = value => typeof value === 'string' && Number.isFinite(Date.parse(value)) ? Date.parse(value) : null;
  const start = date(period?.start ?? config?.billingPeriodStart);
  const end = date(period?.end ?? config?.billingPeriodEnd);
  const type = typeof period?.type === 'string' ? period.type.toUpperCase() : '';
  const duration = start !== null && end !== null ? end - start : NaN;
  const day = 24 * 60 * 60 * 1000;
  const kind = type.includes('WEEK') ? 'weekly' : type.includes('MONTH') ? 'monthly' : type.includes('DAY') ? 'daily'
    : Math.abs(duration - 7 * day) <= 60 * 60 * 1000 ? 'weekly'
      : duration >= 28 * day && duration <= 31 * day ? 'monthly' : 'other';
  const label = { weekly: 'Weekly', monthly: 'Monthly', daily: 'Daily', other: 'Period' }[kind];
  return [{ kind, label, usedPercent: percent(config?.creditUsagePercent), resetsAtMs: end }];
}
export function codexLimits(value, eventMs) {
  if (!value || typeof value !== 'object' || !Number.isFinite(eventMs)) return null;
  const windows = [];
  for (const key of ['primary', 'secondary']) {
    const w = value[key];
    if (!w || typeof w.window_minutes !== 'number' || !Number.isFinite(w.window_minutes) || w.window_minutes <= 0) continue;
    const minutes = w.window_minutes;
    const kind = minutes === 300 ? 'session' : minutes === 10080 ? 'weekly' : 'other';
    const label = kind === 'session' ? 'Session' : kind === 'weekly' ? 'Weekly'
      : minutes % 1440 === 0 ? `${minutes / 1440} days` : minutes % 60 === 0 ? `${minutes / 60} hours` : `${minutes} min`;
    windows.push({ kind, label, usedPercent: percent(w.used_percent),
      resetsAtMs: typeof w.resets_at === 'number' && Number.isFinite(w.resets_at) ? w.resets_at * 1000 : null });
  }
  return { eventMs, planType: typeof value.plan_type === 'string' ? value.plan_type : '', windows };
}
