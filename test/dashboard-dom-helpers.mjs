// Minimal DOM facade for executing the real page module without a browser or
// dependencies. Layout/paint remain explicit manual-review items.
import fs from 'node:fs';
import vm from 'node:vm';
import * as format from '../dashboard/public/format.js';

class Element {
  constructor(document, tag) {
    this.document = document; this.tag = tag; this.children = []; this.attributes = new Map();
    this.listeners = new Map(); this.dataset = {}; this.className = ''; this.hidden = false; this.text = '';
    this.style = { setProperty(name, value) { this[name] = String(value); } };
    this.classList = {
      contains: name => this.className.split(' ').includes(name),
      add: name => this.classList.toggle(name, true),
      toggle: (name, force) => {
        const classes = new Set(this.className.split(' ').filter(Boolean));
        if (force ?? !classes.has(name)) classes.add(name); else classes.delete(name);
        this.className = [...classes].join(' ');
      }
    };
  }
  get childNodes() { return this.children; }
  get clientWidth() { return 900; }
  get offsetWidth() { return 108; }
  get offsetLeft() { return 3 + (this.parent?.children.indexOf(this) ?? 0) * 108; }
  get textContent() { return this.text + this.children.map(child => child.textContent).join(''); }
  set textContent(text) { this.replaceChildren(); this.text = String(text); }
  append(...nodes) {
    for (const child of nodes) {
      if (child.tag === '#fragment') { this.append(...child.children.slice()); continue; }
      if (child.parent) child.parent.children.splice(child.parent.children.indexOf(child), 1);
      child.parent = this; this.children.push(child);
    }
  }
  replaceChildren(...nodes) { for (const child of this.children) child.parent = null; this.children = []; this.text = ''; this.append(...nodes); }
  setAttribute(name, value) { this.attributes.set(name, String(value)); }
  getAttribute(name) { return this.attributes.get(name) ?? null; }
  removeAttribute(name) { this.attributes.delete(name); }
  addEventListener(name, callback) { if (!this.listeners.has(name)) this.listeners.set(name, []); this.listeners.get(name).push(callback); }
  fire(name, event = {}) { return Promise.all((this.listeners.get(name) ?? []).map(fn => fn({ target: this, preventDefault() {}, ...event }))); }
  matches(selector) {
    if (selector === 'button') return this.tag === 'button';
    if (selector === '[aria-checked="true"]') return this.getAttribute('aria-checked') === 'true';
    return selector.startsWith('.') && this.classList.contains(selector.slice(1));
  }
  querySelectorAll(selector) { return this.children.flatMap(child => [...(child.matches(selector) ? [child] : []), ...child.querySelectorAll(selector)]); }
  querySelector(selector) { return this.querySelectorAll(selector)[0]; }
  closest() { return this.tag === 'button' && this.dataset.range ? this : null; }
  focus() {
    this.document.activeElement?.fire('blur'); this.document.activeElement = this; this.fire('focus');
  }
}

export function pageHarness({ fetch, hash = '', saved, storageThrows = false } = {}) {
  const document = new Element(null, 'document'); document.document = document;
  document.visibilityState = 'visible';
  document.createElement = tag => new Element(document, tag);
  document.createDocumentFragment = () => new Element(document, '#fragment');
  const html = fs.readFileSync(new URL('../dashboard/public/index.html', import.meta.url), 'utf8');
  const ids = new Map([...html.matchAll(/id="([^"]+)"/g)].map(match => [match[1], document.createElement('div')]));
  document.getElementById = id => ids.get(id);
  for (const match of html.matchAll(/<button[^>]+data-range="([^"]+)"[^>]*>([^<]+)<\/button>/g)) {
    const button = document.createElement('button'); button.dataset.range = match[1]; button.textContent = match[2];
    ids.get('ranges').append(button);
  }
  const timers = new Map(), frames = [], storage = new Map(saved ? [['aium.range', saved]] : []), requests = [];
  const window = new Element(document, 'window'), location = { hash };
  let sequence = 0;
  const context = {
    ...format, document, window, location, URLSearchParams, AbortController, Intl, Date,
    history: { replaceState(_state, _title, hash) { location.hash = hash; } },
    localStorage: { getItem: key => { if (storageThrows) throw new Error('disabled'); return storage.get(key); },
      setItem: (key, value) => { if (storageThrows) throw new Error('disabled'); storage.set(key, value); } },
    requestAnimationFrame: callback => frames.push(callback), ResizeObserver: class { observe() {} },
    setTimeout: (callback, delay) => { timers.set(++sequence, { callback, delay }); return sequence; },
    clearTimeout: id => timers.delete(id),
    fetch: async (url, options) => { requests.push({ url, options }); return { ok: true, json: async () => fetch(url, options) }; }
  };
  const source = fs.readFileSync(new URL('../dashboard/public/app.js', import.meta.url), 'utf8').replace(/^import[^\n]+\n/, '');
  vm.runInNewContext(source, context, { filename: 'app.js' });
  return { document, window, location, storage, requests, timers, frames, get: id => ids.get(id),
    async settle() { await new Promise(resolve => setImmediate(resolve)); },
    async tick() { const entry = timers.entries().next().value; if (!entry) throw new Error('No timer'); timers.delete(entry[0]); await entry[1].callback(); } };
}
