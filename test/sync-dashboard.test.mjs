import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { createDashboardFixture } from '../scripts/dashboard-fixture.mjs';
import { openDb } from '../collector/lib/db.mjs';
import { queryApi } from '../dashboard/api.mjs';
import * as format from '../dashboard/public/format.js';
import { workspace } from './sync-helpers.mjs';

// A DOM facade executes the real modules against the real fixture API queries.
// Bitmap layout is verified separately by previews or a headless browser.
class Element {
  constructor(document, tag) {
    this.document = document; this.tag = tag; this.children = []; this.attributes = new Map(); this.listeners = new Map();
    this.dataset = {}; this.className = ''; this.hidden = false; this.text = '';
    this.style = { setProperty(name, value) { this[name] = value; } };
    this.classList = { contains: name => this.className.split(' ').includes(name),
      add: name => this.classList.toggle(name, true), remove: name => this.classList.toggle(name, false),
      toggle: (name, force) => { const values = new Set(this.className.split(' ').filter(Boolean)); if (force ?? !values.has(name)) values.add(name); else values.delete(name); this.className = [...values].join(' '); } };
  }
  get childNodes() { return this.children; }
  get clientWidth() { return 900; }
  get offsetWidth() { return 80 + this.textContent.length * 3; }
  get offsetLeft() { return (this.parent?.children.indexOf(this) ?? 0) * 110 + 3; }
  get textContent() { return this.text + this.children.map(c => c.textContent).join(''); }
  set textContent(value) { this.replaceChildren(); this.text = String(value); }
  getClientRects() { return this.hidden ? [] : [{}]; }
  append(...items) { for (const item of items) { if (item.tag === '#fragment') { this.append(...item.children.slice()); continue; } item.remove(); item.parent = this; this.children.push(item); } }
  remove() { if (this.parent) this.parent.children.splice(this.parent.children.indexOf(this), 1); this.parent = null; }
  replaceChildren(...items) { for (const item of this.children) item.parent = null; this.children = []; this.text = ''; this.append(...items); }
  setAttribute(key, value) { this.attributes.set(key, String(value)); if (key.startsWith('data-')) this.dataset[key.slice(5)] = String(value); }
  getAttribute(key) { return this.attributes.get(key) ?? (key.startsWith('data-') ? this.dataset[key.slice(5)] : null); }
  removeAttribute(key) { this.attributes.delete(key); }
  contains(other) { return other === this || this.children.some(c => c.contains(other)); }
  matches(selector) {
    if (selector === 'button') return this.tag === 'button';
    if (selector.startsWith('.')) return this.classList.contains(selector.slice(1));
    const attr = /^\[([^=]+)="([^"]*)"\]$/.exec(selector); return Boolean(attr && this.getAttribute(attr[1]) === attr[2]);
  }
  closest(selector) { return this.matches(selector) ? this : this.parent?.closest(selector); }
  querySelectorAll(selector) { return this.children.flatMap(c => [...(c.matches(selector) ? [c] : []), ...c.querySelectorAll(selector)]); }
  querySelector(selector) { return this.querySelectorAll(selector)[0]; }
  addEventListener(key, fn) { if (!this.listeners.has(key)) this.listeners.set(key, []); this.listeners.get(key).push(fn); }
  async fire(key, event = {}) { for (const fn of this.listeners.get(key) ?? []) await fn({ target: this, preventDefault() {}, ...event }); }
  focus() { this.document.activeElement = this; }
}
function harness(db, { storageThrows = false, savedDevice = '' } = {}) {
  const document = new Element(null, 'document'); document.document = document; document.visibilityState = 'visible';
  document.createElement = tag => new Element(document, tag); document.createDocumentFragment = () => document.createElement('#fragment');
  const html = fs.readFileSync(new URL('../dashboard/public/index.html', import.meta.url), 'utf8');
  const ids = new Map([...html.matchAll(/id="([^"]+)"/g)].map(m => [m[1], document.createElement('div')]));
  document.getElementById = id => ids.get(id);
  ids.get('ranges').append(ids.get('range-pill')); ids.get('range-pill').setAttribute('aria-hidden', 'true');
  const machinePill = document.createElement('span'); machinePill.setAttribute('aria-hidden', 'true'); ids.get('machines').append(machinePill);
  for (const [value, text] of [['today','Today'], ['7d','7 days'], ['30d','30 days']]) {
    const b = document.createElement('button'); b.setAttribute('data-range', value); b.textContent = text; ids.get('ranges').append(b);
  }
  const frames = [], requests = [], storage = new Map([['aium.device', savedDevice]]), timers = new Map(); let sequence = 0;
  const window = new Element(document, 'window');
  const context = { ...format, document, window, URLSearchParams, AbortController, Date, Intl, location: { hash: '' },
    history: { replaceState() {} }, localStorage: { getItem(key) { if (storageThrows) throw new Error(); return storage.get(key); }, setItem(key, value) { if (storageThrows) throw new Error(); storage.set(key, value); } },
    ResizeObserver: class { observe() {} }, requestAnimationFrame: fn => frames.push(fn),
    setTimeout: (fn, delay) => { timers.set(++sequence, { fn, delay }); return sequence; }, clearTimeout: id => timers.delete(id),
    fetch: async url => { requests.push(url); const u = new URL(url, 'http://127.0.0.1'); return { ok: true, json: async () => queryApi(db, u.pathname, u.searchParams, { now: Date.now(), config: {}, collecting: false }) }; } };
  const segmented = fs.readFileSync(new URL('../dashboard/public/segmented.js', import.meta.url), 'utf8').replace(/^export /gm, '');
  const app = fs.readFileSync(new URL('../dashboard/public/app.js', import.meta.url), 'utf8').replace(/^import[^\n]+\n/gm, '');
  vm.runInNewContext(segmented + '\n' + app, context);
  return { get: id => ids.get(id), frames, requests, storage, document, settle: () => new Promise(resolve => setImmediate(resolve)) };
}
test('dashboard machines select through the shared keyboard component and filter every usage query', async t => {
  const root = workspace(t), f = createDashboardFixture(root, { twoDevices: true, days: 3, recordsPerDay: 120 });
  const db = openDb(f.data + '/usage.db');
  try {
    const page = harness(db); await page.settle();
    assert.equal(page.get('machine-filter').hidden, false);
    const buttons = page.get('machines').querySelectorAll('button');
    assert.deepEqual(buttons.map(b => b.textContent), ['All', 'Laptop', 'Desktop']);
    assert.equal(page.get('account-head').children[0].children.length, 5);
    assert.match(page.get('machines-strip').textContent, /Clock off by 10 min/);
    assert.equal(page.get('machines').classList.contains('ready'), false);
    while (page.frames.length) page.frames.shift()();
    assert.equal(page.get('machines').classList.contains('ready'), true);
    page.requests.length = 0;
    await page.get('machines').fire('keydown', { key: 'ArrowRight' }); await page.settle();
    assert.equal(page.storage.get('aium.device'), 'd-laptop');
    assert.equal(page.document.activeElement.textContent, 'Laptop');
    assert.equal(page.get('account-head').children[0].children.length, 3);
    for (const route of page.requests.filter(url => /\/api\/(summary|daily|breakdown|sessions|accounts)/.test(url)))
      assert.equal(new URL(route, 'http://127.0.0.1').searchParams.get('device'), 'd-laptop');
    await page.get('ranges').fire('click', { target: page.get('ranges').querySelectorAll('button')[0] }); await page.settle();
    assert.ok(page.requests.some(url => url.startsWith('/api/hourly?') && url.includes('device=d-laptop')));
  } finally { db.close(); }
});
test('one device hides the filter and disabled storage does not stop rendering', async t => {
  const root = workspace(t), f = createDashboardFixture(root, { days: 1, recordsPerDay: 12 });
  const db = openDb(f.data + '/usage.db');
  try {
    const page = harness(db, { storageThrows: true }); await page.settle();
    assert.equal(page.get('machine-filter').hidden, true);
    assert.ok(page.get('account-rows').children.length > 0);
    assert.equal(page.get('banner').hidden, true);
  } finally { db.close(); }
});
