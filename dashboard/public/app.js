import { compactTokens, number, share, dateLabel, startedLabel, prettyModel, canonicalRange, chartTitle, chartStep, chartLabel, deltaChip, heroFacts, validMonth, monthLabel, monthDelta, monthChartRows, selectedView, freshTokens, splitPercentages, Segmented } from './format.js';

const el = id => document.getElementById(id);
const emptyText = 'No usage in this range yet.';
const ranges = ['today', '7d', '30d'];
const seriesDefs = [
  { id: 'claude', name: 'Claude' }, { id: 'claudeOther', name: 'Claude, other accounts' },
  { id: 'codex', name: 'Codex' }, { id: 'other', name: 'Grok + Pi + other tools' }
];
let range = '30d', month = null, monthPicker, pickerPromise, controller, timer, collecting = false;
let device = '', devices = [], deviceKey = '';
try { device = localStorage.getItem('aium.device') || ''; } catch { /* Optional persistence. */ }
const segmentEnvironment = { createObserver: callback => new ResizeObserver(callback), requestFrame: callback => requestAnimationFrame(callback) };
const rangeControl = new Segmented(el('ranges'), { ...segmentEnvironment, pill: el('range-pill'), attribute: 'data-range', onChange: value => { selectRange(value); load(); } });
const machineControl = new Segmented(el('machines'), { ...segmentEnvironment, pill: el('machine-pill'), attribute: 'data-device', onChange: value => {
  monthPicker?.close();
  device = value; try { localStorage.setItem('aium.device', value); } catch { /* Optional persistence. */ }
  load();
} });
const deviceQuery = query => query + (device ? '&device=' + encodeURIComponent(device) : '');
// Chart interaction state that has to survive the periodic re-render of the same view.
const chartView = { key: null, length: 0, roving: 0, hovered: null, dismissed: false };
function node(tag, text, className) {
  const result = document.createElement(tag);
  if (text !== undefined) result.textContent = text;
  if (className) result.className = className;
  return result;
}
function empty() { return node('p', emptyText, 'empty'); }
// Failures are tagged so the page can tell "the server is gone" (network), "the server refused" (http) and
// "we could not display the data" (anything else, e.g. a rendering bug) apart.
async function api(url, options = {}) {
  let response;
  try { response = await fetch(url, { credentials: 'same-origin', cache: 'no-store', ...options }); }
  catch (error) { if (error?.name !== 'AbortError' && error && typeof error === 'object') error.network = true; throw error; }
  if (!response.ok) {
    const error = new Error(response.status === 403 ? 'Access expired. Open the dashboard again from the tray.' : 'Request failed (' + response.status + ')');
    error.http = true; throw error;
  }
  try { return await response.json(); }
  catch (error) {
    // A body that dies mid-read is a network failure; a body that is not JSON is not.
    if (error?.name !== 'AbortError' && !(error instanceof SyntaxError) && error && typeof error === 'object') error.network = true;
    throw error;
  }
}
function stopped(error) {
  el('banner').textContent = error?.http ? error.message
    : error?.network ? 'Dashboard stopped \u2014 open it again from the tray' : 'Something went wrong displaying the data';
  el('banner').hidden = false;
}
function busy(value) {
  collecting = value; el('refresh').disabled = value;
  el('refresh').textContent = value ? 'Refreshing\u2026' : 'Refresh';
}
function schedule(delay = 60000, callback = load) {
  clearTimeout(timer);
  if (document.visibilityState === 'visible') timer = setTimeout(callback, delay);
}
async function pollRefresh() {
  if (document.visibilityState !== 'visible') return;
  controller?.abort();
  const request = new AbortController(); controller = request;
  try {
    const status = await api('/api/status', { signal: request.signal });
    if (request.signal.aborted) return;
    busy(status.collecting);
    if (collecting) schedule(1000, pollRefresh); else load();
  } catch (error) {
    if (error.name !== 'AbortError') { stopped(error); schedule(60000); }
  }
}
function positionPill() {
  rangeControl.position();
}
function selectRange(value, persist = true) {
  value = canonicalRange(value);
  if (!ranges.includes(value)) return;
  range = value; month = null; monthPicker?.close();
  el('ranges').classList.toggle('month-view', false); updateMonthButton();
  for (const button of el('ranges').querySelectorAll('button')) {
    const selected = button.dataset.range === range;
    button.setAttribute('aria-checked', String(selected)); button.tabIndex = selected ? 0 : -1;
    button.style.color = selected ? 'var(--text)' : 'var(--secondary)';
  }
  positionPill();
  if (persist) rememberView();
}
function rememberView() {
  const view = month ? 'month=' + month : 'range=' + range;
  history.replaceState(null, '', '#' + view);
  try { localStorage.setItem('aium.view', view); if (!month) localStorage.setItem('aium.range', range); } catch { /* Optional persistence. */ }
}
function updateMonthButton() {
  const button = el('month-picker'), label = month ? monthLabel(month) : 'Month';
  if (monthPicker) monthPicker.setValue(month, label);
  else {
    button.classList.toggle('is-selected', Boolean(month));
    const text = button.querySelector('.dropdown-label');
    if (text) text.textContent = label; else button.textContent = label;
  }
}
function selectMonth(value, persist = true) {
  if (!validMonth(value)) return;
  month = value; el('ranges').classList.add('month-view');
  for (const button of el('ranges').querySelectorAll('button')) {
    button.setAttribute('aria-checked', 'false'); button.tabIndex = button.dataset.range === range ? 0 : -1;
    button.style.color = 'var(--secondary)';
  }
  updateMonthButton(); if (persist) rememberView();
}
async function ensureMonthPicker() {
  if (!pickerPromise) pickerPromise = import('./dropdown.js').then(({ Dropdown }) => {
    const button = el('month-picker');
    button.removeEventListener('click', activateMonthPicker); button.removeEventListener('keydown', activateMonthPicker);
    monthPicker = new Dropdown(button, {
      label: 'Month', value: month, onChange: value => { selectMonth(value); load(); }, onError: stopped,
      loadOptions: async ({ signal }) => {
        const months = await api(deviceQuery('/api/months?'), { signal });
        const largest = months.reduce((largest, row) => Math.max(largest, row.tokens), 0);
        return months.map(row => ({ value: row.month, label: row.label + (row.partial ? ' (so far)' : ''), buttonLabel: row.label,
          detail: compactTokens(row.tokens), share: largest > 0 ? row.tokens / largest * 100 : 0 }));
      }
    });
    updateMonthButton(); return monthPicker;
  }).catch(error => { pickerPromise = null; throw error; });
  return pickerPromise;
}
async function activateMonthPicker(event) {
  if (event.key && !['Enter', ' ', 'ArrowDown', 'ArrowUp'].includes(event.key)) return;
  event.preventDefault();
  try { const picker = await ensureMonthPicker(); if (document.visibilityState === 'visible') await picker.open(event.key === 'ArrowUp' ? 'last' : 'first'); }
  catch (error) { stopped(error); }
}

function renderHero(summary, rows) {
  const hasUsage = summary.records > 0;
  el('hero-empty').hidden = hasUsage;
  el('hero-main').hidden = !hasUsage; el('facts').hidden = !hasUsage;
  if (!hasUsage) return;
  el('tokens').textContent = compactTokens(summary.tokens);
  el('view-title').hidden = !month; el('view-title').textContent = month ? summary.label : '';
  el('delta').textContent = month ? monthDelta(summary) : deltaChip(summary.tokens, summary.previous.tokens, range);
  el('activity').textContent = number(summary.sessions) + ' sessions \u00b7 ' + number(summary.records) + ' model calls';
  el('fresh-input').textContent = freshTokens(summary.input); el('fresh-input').title = 'Input: ' + number(summary.input) + ' tokens';
  el('fresh-output').textContent = freshTokens(summary.output); el('fresh-output').title = 'Output: ' + number(summary.output) + ' tokens';
  const values = [summary.cacheRead, summary.cacheWrite, summary.input + summary.output];
  const total = values.reduce((sum, value) => sum + value, 0);
  const percentages = splitPercentages(summary.input, summary.output, summary.cacheRead, summary.cacheWrite);
  const names = ['Cache read', 'Cache write', 'Input + output'], ids = ['cache', 'output', 'input'];
  const exact = names.map((name, index) => name + ': ' + number(values[index]) + ' tokens');
  el('split').title = exact.join('\n'); el('split').setAttribute('aria-label', exact.join('; '));
  const split = document.createDocumentFragment(), legend = document.createDocumentFragment();
  values.forEach((value, index) => {
    const segment = node('span', undefined, 'split-segment split-' + ids[index]);
    segment.title = exact[index];
    // A zero share gets no sliver at all; a tiny non-zero share keeps a visible minimum.
    segment.style.minWidth = index > 0 && value > 0 ? '4px' : '0px';
    segment.hidden = !(value > 0);
    if (index < 2) segment.style.width = percentages[index];
    if (total > 0) split.append(segment);
    const label = node('span', undefined, 'legend-item');
    label.title = exact[index];
    label.append(node('span', undefined, 'split-dot split-' + ids[index]), node('span', names[index] + ' ' + percentages[index]));
    legend.append(label);
  });
  el('split').replaceChildren(split); el('split-legend').replaceChildren(legend);
  const facts = document.createDocumentFragment();
  for (const fact of heroFacts(summary, rows, month ? 'month' : range)) {
    const item = node('div', undefined, 'fact');
    const value = node('strong', fact.value);
    if (fact.title) value.title = fact.title;
    item.append(node('span', fact.label, 'fact-label'), value, node('span', fact.note, 'fact-note'));
    facts.append(item);
  }
  el('facts').replaceChildren(facts);
}
function ranking(id, rows, total, tools) {
  const fragment = document.createDocumentFragment();
  for (const row of rows.filter(row => row.records > 0).sort((a, b) => b.tokens - a.tokens || a.name.localeCompare(b.name))) {
    const item = node('div', undefined, 'rank-row'), detail = node('div', undefined, 'rank-detail');
    detail.append(node('span', tools ? row.name : prettyModel(row.model), 'rank-name'));
    const numbers = node('span', undefined, 'rank-numbers');
    if (tools) numbers.append(node('span', number(row.records) + ' calls', 'rank-calls'));
    numbers.append(node('span', share(row.tokens, total), 'rank-share'), node('span', compactTokens(row.tokens), 'rank-tokens'));
    detail.append(numbers);
    const track = node('div', undefined, 'share-track'), fill = node('div', undefined, 'share-fill');
    fill.style.width = total > 0 ? Math.min(100, row.tokens / total * 100) + '%' : '0%'; track.append(fill);
    item.append(detail, track); fragment.append(item);
  }
  el(id).replaceChildren(fragment.childNodes.length ? fragment : empty());
}
function sessionsTable(sessions) {
  el('session-empty').replaceChildren(...(sessions.length ? [] : [empty()]));
  el('session-table').hidden = !sessions.length;
  const fragment = document.createDocumentFragment();
  for (const session of sessions) {
    const row = node('tr');
    const values = [session.name, startedLabel(session.firstTsMs), session.models.map(prettyModel).join(', '), number(session.records), compactTokens(session.tokens)];
    values.forEach((value, index) => { const cell = node('td', value, index > 2 ? 'numeric' : undefined); row.append(cell); });
    fragment.append(row);
  }
  el('session-rows').replaceChildren(fragment);
}
function renderMachines(rows) {
  devices = [...rows].sort((a, b) => Number(b.local) - Number(a.local) || (a.firstSeenMs ?? 0) - (b.firstSeenMs ?? 0) || a.id.localeCompare(b.id));
  if (!devices.some(d => d.id === device)) device = '';
  el('machine-filter').hidden = devices.length <= 1;
  const key = JSON.stringify(devices.map(d => [d.id, d.name]));
  if (key !== deviceKey) {
    deviceKey = key;
    const buttons = [];
    for (const item of [{ id: '', name: 'All' }, ...devices]) {
      const button = node('button', item.name); button.type = 'button'; button.setAttribute('role', 'radio');
      button.setAttribute('data-device', item.id); buttons.push(button);
    }
    el('machines').replaceChildren(el('machine-pill'), ...buttons);
    el('machines').classList.toggle('ready', false);
  }
  machineControl.select(device);
  const strip = document.createDocumentFragment();
  for (const d of devices) {
    const minutes = d.lastSyncMs ? Math.max(0, Math.floor((Date.now() - d.lastSyncMs) / 60000)) : null;
    const text = d.name + ' · ' + (minutes === null ? 'not synced yet' : 'synced ' + minutes + ' min ago');
    const item = node('span', text, 'machine-status');
    if (Math.abs(d.skewMs ?? 0) > 120000) { item.classList.add('clock-warning'); item.append(node('span', ' · Clock off by ' + Math.round(Math.abs(d.skewMs) / 60000) + ' min')); }
    strip.append(item);
  }
  el('machines-strip').replaceChildren(strip); el('machines-strip').hidden = devices.length <= 1;
}
function accountsTable(accounts, withDevices = true) {
  const head = node('tr'), body = document.createDocumentFragment();
  const split = device || !withDevices ? [] : devices;
  for (const title of ['Account', 'Tokens', 'Sessions', ...split.map(d => d.name)]) {
    const cell = node('th', title); cell.scope = 'col'; head.append(cell);
  }
  for (const account of accounts) {
    const row = node('tr'); row.append(node('td', account.name));
    for (const value of [compactTokens(account.tokens), number(account.sessions), ...split.map(d => compactTokens(account.byDevice[d.id]?.tokens ?? 0))]) row.append(node('td', value, 'numeric'));
    body.append(row);
  }
  el('account-head').replaceChildren(head); el('account-rows').replaceChildren(body);
  el('account-empty').hidden = accounts.length > 0;
}
function renderChart(rows, tools) {
  const activeSeries = seriesDefs.filter(series => rows.some(row => row.series[series.id] > 0))
    .map(series => series.id === 'other' ? { ...series, name: tools.filter(tool => !['claude', 'codex'].includes(tool.tool)).map(tool => tool.name).join(' + ') || 'Other tools' } : series);
  const legend = document.createDocumentFragment();
  for (const series of activeSeries) {
    const label = node('span', undefined, 'legend-item');
    label.append(node('span', undefined, 'swatch series-' + series.id), node('span', series.name)); legend.append(label);
  }
  el('legend').replaceChildren(legend);
  el('chart-table').replaceChildren();
  // Capture before the old bars are discarded: browsers do not reliably fire blur/mouseleave on removal.
  const previousBars = el('chart').querySelector('.bars');
  const previousFocus = previousBars ? [...previousBars.children].indexOf(document.activeElement) : -1;
  const key = month ?? range, sameView = chartView.key === key && chartView.length === rows.length;
  const restore = sameView ? { focus: previousFocus, hovered: chartView.hovered, dismissed: chartView.dismissed, roving: chartView.roving }
    : { focus: -1, hovered: null, dismissed: false, roving: 0 };
  Object.assign(chartView, { key, length: rows.length, roving: restore.roving, hovered: null, dismissed: false });
  if (!rows.some(row => row.records > 0)) { chartView.key = null; el('chart').replaceChildren(empty()); return; }
  const maximum = Math.max(...rows.map(row => row.tokens));
  const step = chartStep(maximum, Boolean(month)), ceiling = step * 3;
  const height = month ? 200 : 240;
  el('chart').style.setProperty('--plot-height', height + 'px');
  const layout = node('div', undefined, 'chart-layout'), axis = node('div', undefined, 'axis');
  axis.setAttribute('aria-hidden', 'true');
  for (const value of [ceiling, step * 2, step, 0]) axis.append(node('span', compactTokens(value)));
  const plot = node('div', undefined, 'plot'), grid = node('div', undefined, 'grid');
  grid.setAttribute('aria-hidden', 'true');
  for (let i = 0; i < 4; i++) grid.append(node('div'));
  const bars = node('div', undefined, 'bars'), labels = node('div', undefined, 'x-labels');
  bars.style.setProperty('--columns', rows.length); labels.style.setProperty('--columns', rows.length);
  for (const grid of [bars, labels]) grid.style.setProperty('--bar-gap', month || range === '30d' ? '4px' : '10px');
  labels.setAttribute('aria-hidden', 'true');
  const tooltip = node('div', undefined, 'tooltip'); tooltip.id = 'chart-tooltip'; tooltip.hidden = true; tooltip.setAttribute('role', 'tooltip');
  let hovered = null, focused = null;
  // Roving tabindex: exactly one bar is a Tab stop, and it follows focus.
  const setRoving = index => { chartView.roving = index; [...bars.children].forEach((bar, i) => { bar.tabIndex = i === index ? 0 : -1; }); };
  const show = index => {
    for (const button of bars.children) { button.classList.toggle('active', button === bars.children[index]); button.removeAttribute('aria-describedby'); }
    bars.classList.toggle('active', index !== null); tooltip.hidden = index === null;
    if (index === null) return;
    const row = rows[index], title = dateLabel(row.day) + (row.hour === undefined ? '' : ', ' + dateLabel(row.day, row.hour));
    tooltip.replaceChildren(node('strong', title + ' \u00b7 ' + compactTokens(row.tokens) + ' tokens'));
    for (const series of activeSeries) {
      const detail = node('div', undefined, 'tooltip-row'), name = node('span', undefined, 'legend-item');
      name.append(node('span', undefined, 'swatch series-' + series.id), node('span', series.name));
      detail.append(name, node('span', compactTokens(row.series[series.id]))); tooltip.append(detail);
    }
    // Clamp both ends so the popup stays inside the chart even on phones.
    const half = Math.min(115, plot.clientWidth / 2);
    tooltip.style.left = Math.max(half, Math.min(plot.clientWidth - half, (index + .5) / rows.length * plot.clientWidth)) + 'px';
    bars.children[index].setAttribute('aria-describedby', tooltip.id);
  };
  rows.forEach((row, index) => {
    const button = node('button', undefined, 'day-bar'); button.type = 'button';
    const label = dateLabel(row.day) + (row.hour === undefined ? '' : ', ' + dateLabel(row.day, row.hour));
    button.setAttribute('aria-label', label + ': ' + number(row.tokens) + ' tokens');
    const nonzero = activeSeries.filter(series => row.series[series.id] > 0);
    // Reserve the two-pixel gaps and minimum segment heights within the plot.
    const heights = nonzero.map(series => Math.max(2, row.series[series.id] / ceiling * height));
    const available = height - Math.max(0, nonzero.length - 1) * 2;
    const totalHeight = heights.reduce((sum, height) => sum + height, 0);
    const scale = totalHeight > available ? (available - 2 * nonzero.length) / (totalHeight - 2 * nonzero.length) : 1;
    for (const [i, series] of nonzero.entries()) {
      const segment = node('span', undefined, 'segment series-' + series.id);
      segment.style.height = 2 + (heights[i] - 2) * scale + 'px'; button.append(segment);
    }
    button.tabIndex = index === restore.roving ? 0 : -1;
    button.addEventListener('mouseenter', () => { hovered = chartView.hovered = index; chartView.dismissed = false; show(hovered); });
    button.addEventListener('mouseleave', () => { hovered = chartView.hovered = null; show(focused); });
    button.addEventListener('focus', () => { focused = index; setRoving(index); show(focused); });
    button.addEventListener('blur', () => { focused = null; chartView.dismissed = false; show(hovered); });
    button.addEventListener('keydown', event => {
      if (['ArrowLeft', 'ArrowRight', 'Home', 'End', 'Escape'].includes(event.key)) {
        event.preventDefault();
        if (event.key === 'Escape') { chartView.dismissed = true; show(null); return; }
        chartView.dismissed = false;
        const next = event.key === 'Home' ? 0 : event.key === 'End' ? rows.length - 1 : (index + (event.key === 'ArrowRight' ? 1 : rows.length - 1)) % rows.length;
        bars.children[next].focus();
      }
    });
    bars.append(button);
    const every = month ? 5 : range === 'today' ? 3 : range === '7d' ? 1 : 5;
    labels.append(node('span', index % every === 0 || index === rows.length - 1 ? month ? String(index + 1) : chartLabel(row, range) : ''));
  });
  plot.append(grid, bars, labels, tooltip); layout.append(axis, plot); el('chart').replaceChildren(layout);
  // The tooltip is positioned from the live plot width, so restoring happens once the new bars are attached.
  if (restore.hovered !== null && restore.hovered < rows.length) { hovered = chartView.hovered = restore.hovered; show(hovered); }
  if (restore.focus >= 0 && restore.focus < rows.length) {
    bars.children[restore.focus].focus({ preventScroll: true });
    if (restore.dismissed) { chartView.dismissed = true; show(null); }
    else if (hovered !== null) show(hovered);
  }
  const table = node('table'), head = node('thead'), header = node('tr'), body = node('tbody');
  table.append(node('caption', !month && range === 'today' ? 'Tokens per hour' : 'Tokens per day'));
  for (const title of ['Date', 'Total', ...activeSeries.map(series => series.name)]) { const th = node('th', title); th.scope = 'col'; header.append(th); }
  head.append(header);
  for (const row of rows) {
    const tr = node('tr'), date = node('th', row.day + (row.hour === undefined ? '' : ' ' + dateLabel(row.day, row.hour))); date.scope = 'row'; tr.append(date);
    for (const value of [row.tokens, ...activeSeries.map(series => row.series[series.id])]) tr.append(node('td', number(value)));
    body.append(tr);
  }
  table.append(head, body); el('chart-table').append(table);
}
async function load() {
  if (document.visibilityState !== 'visible') return;
  clearTimeout(timer); controller?.abort();
  const request = new AbortController(); controller = request;
  const selected = range, selectedMonth = month;
  try {
    // Optional views are negotiated so an older server can still show usage
    // during an upgrade. Failed supported endpoints retain normal error handling.
    const status = await api('/api/status', { signal: request.signal });
    if (request.signal.aborted) return;
    const known = status.capabilities?.devices && status.deviceCount !== 0
      ? await api('/api/devices', { signal: request.signal }) : [];
    if (request.signal.aborted) return;
    renderMachines(known);
    const selectedDevice = device;
    const selection = deviceQuery(selectedMonth ? 'month=' + selectedMonth : 'range=' + selected);
    const summary = await api('/api/summary?' + selection, { signal: request.signal });
    if (request.signal.aborted) return;
    const query = new URLSearchParams(selectedMonth ? { month: selectedMonth } : { from: summary.from, to: summary.to });
    if (selectedDevice) query.set('device', selectedDevice);
    const [days, tools, models, sessions, accounts] = await Promise.all([
      api(!selectedMonth && selected === 'today' ? deviceQuery('/api/hourly?day=' + summary.from) : '/api/daily?' + query + '&series=1', { signal: request.signal }),
      api('/api/breakdown?' + query + '&by=account', { signal: request.signal }),
      api('/api/breakdown?' + query + '&by=model', { signal: request.signal }),
      api('/api/sessions?' + query + '&sort=tokens&limit=5', { signal: request.signal }),
      status.capabilities?.accounts ? api('/api/accounts?' + query, { signal: request.signal }) : null
    ]);
    if (request.signal.aborted || range !== selected || month !== selectedMonth || device !== selectedDevice) return;
    const time = new Date(status.generatedAt ?? Date.now()).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit', hour12: false });
    el('subtitle').textContent = 'Updated ' + time;
    el('banner').textContent = status.configError ? 'config.json is invalid, so defaults are being used.' : '';
    el('banner').hidden = !status.configError; busy(status.collecting);
    el('chart-title').textContent = selectedMonth ? 'Tokens per day, ' + summary.label : chartTitle(selected);
    renderHero(summary, days); renderChart(monthChartRows(summary, days), summary.tools); ranking('tools', tools, summary.tokens, true); ranking('models', models, summary.tokens, false); sessionsTable(sessions.sessions);
    accountsTable(status.capabilities?.accounts ? accounts : tools, Boolean(status.capabilities?.accounts));
    schedule(collecting ? 1000 : 60000, collecting ? pollRefresh : load);
  } catch (error) {
    if (error.name !== 'AbortError') { stopped(error); schedule(60000); }
  }
}
async function refresh() {
  if (document.visibilityState !== 'visible' || collecting) return;
  busy(true); clearTimeout(timer);
  // A load still in flight would otherwise finish after the POST, clear the busy state and replace the poll timer.
  controller?.abort(); controller = null;
  try { await api('/api/refresh', { method: 'POST' }); schedule(250, pollRefresh); }
  catch (error) { busy(false); stopped(error); schedule(60000); }
}
let saved, savedView;
try { saved = localStorage.getItem('aium.range'); savedView = localStorage.getItem('aium.view'); } catch { /* Optional persistence. */ }
function restoreView() {
  const view = selectedView(location.hash, savedView, saved, range);
  if (view.month) selectMonth(view.month); else selectRange(view.range);
}
restoreView();
window.addEventListener('hashchange', () => { restoreView(); load(); });
el('month-picker').addEventListener('click', activateMonthPicker);
el('month-picker').addEventListener('keydown', activateMonthPicker);
el('refresh').addEventListener('click', refresh);
document.addEventListener('visibilitychange', () => {
  clearTimeout(timer);
  if (document.visibilityState === 'visible') load(); else { controller?.abort(); monthPicker?.close(); }
});
load();
