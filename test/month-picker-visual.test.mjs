import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { Dropdown, dropdownPalette } from '../dashboard/public/dropdown.js';
import { queryApi } from '../dashboard/api.mjs';
import { fixture, now } from './dashboard-helpers.mjs';
import { pageHarness } from './dashboard-dom-helpers.mjs';

test('dropdown surfaces and options stay opaque in light, dark and scoped themes', () => {
  assert.equal(dropdownPalette(false)['--dropdown-surface'], '#FFFFFF');
  assert.equal(dropdownPalette(true)['--dropdown-surface'], '#2B2B2B');
  const scoped = dropdownPalette(true, { '--card': '#232323', '--text': '#FFFFFF', '--selected': '#16314A' });
  assert.equal(scoped['--dropdown-surface'], '#232323'); assert.equal(scoped['--selected'], '#16314A');
  for (const invalid of ['transparent', 'rgba(0,0,0,.4)', '#23232380', '#abcxyz', 'var(--missing)']) {
    assert.equal(dropdownPalette(true, { '--card': invalid })['--dropdown-surface'], '#2B2B2B');
    assert.equal(dropdownPalette(false, { '--card': invalid })['--dropdown-surface'], '#FFFFFF');
  }
  const css = fs.readFileSync(new URL('../dashboard/public/app.css', import.meta.url), 'utf8');
  for (const selector of ['.dropdown-menu {', '.dropdown-option {']) {
    const start = css.indexOf(selector), rule = css.slice(start, css.indexOf('}', start));
    assert.match(rule, /background:var\(--dropdown-surface,#FFFFFF\)/);
    assert.doesNotMatch(rule, /background:transparent/);
  }
  assert.match(css.split('@media(prefers-color-scheme:dark)')[1], /--dropdown-surface:#2B2B2B/);
});

test('body portal copies the trigger theme and follows OS and ancestor theme changes while open', async () => {
  const page = pageHarness({ fetch() { throw new Error('No data needed for this component test'); } });
  const document = page.document, window = page.window;
  const decorate = node => {
    node.ownerDocument = document; node.scrollTop = 0; node.scrollHeight = node.clientHeight = 100;
    node.offsetTop = 0; node.offsetHeight = 30;
    node.getBoundingClientRect = () => ({ top: 100, bottom: 140, right: 900 });
    node.contains = target => node === target || node.children.some(child => child.contains(target));
    node.removeEventListener = (name, fn) => node.listeners.set(name, (node.listeners.get(name) ?? []).filter(item => item !== fn));
    return node;
  };
  const create = document.createElement; document.createElement = tag => decorate(create(tag));
  document.body = document.createElement('body'); document.defaultView = window;
  decorate(document); decorate(window); window.innerWidth = 1000; window.innerHeight = 800;
  let tokens = { '--card': '#FFFFFF', '--text': '#1A1A1A' }, scheme = 'light dark', observer;
  const listeners = new Set(), media = { matches: false, addEventListener: (_name, fn) => listeners.add(fn), removeEventListener: (_name, fn) => listeners.delete(fn) };
  window.matchMedia = () => media;
  window.getComputedStyle = () => ({ colorScheme: scheme, getPropertyValue: name => tokens[name] ?? '' });
  window.MutationObserver = class {
    constructor(callback) { this.callback = callback; this.nodes = []; observer = this; }
    observe(node) { this.nodes.push(node); }
    disconnect() { this.nodes = []; }
  };
  const button = document.createElement('button'); button.parentElement = document.body;
  const dropdown = new Dropdown(button, { options: [{ value: 'oct', label: 'October 2026' }] });
  assert.equal(dropdown.menu.parent, document.body); assert.equal(dropdown.menu.style['--dropdown-surface'], '#FFFFFF');
  await dropdown.open();
  assert.deepEqual(observer.nodes, [button, document.body]);
  tokens = { '--card': '#232323', '--text': '#FFFFFF', '--secondary': '#C2C2C2' }; media.matches = true;
  for (const callback of listeners) callback();
  assert.equal(dropdown.menu.style['--dropdown-surface'], '#232323');
  assert.equal(dropdown.menu.style.colorScheme, 'dark');
  assert.equal(dropdown.menu.style['--text'], '#FFFFFF'); assert.equal(dropdown.menu.style['--selected-text'], '#4CC2FF');
  // A scoped light theme must override a dark OS preference outside its container.
  tokens = { '--card': '#FFFFFF', '--text': '#1A1A1A' }; scheme = 'light'; observer.callback();
  assert.equal(dropdown.menu.style['--dropdown-surface'], '#FFFFFF'); assert.equal(dropdown.menu.style['--secondary'], '#5B5B5B');
  assert.equal(dropdown.menu.style.colorScheme, 'light');
  dropdown.close(); assert.equal(listeners.size, 0); assert.equal(observer.nodes.length, 0);
});

test('month view gives every segment the inactive colour and choosing a segment restores its active colour', async t => {
  const f = fixture(t), db = new DatabaseSync(f.file, { readOnly: true });
  try {
    const page = pageHarness({ hash: '#month=2026-10', fetch(url) {
      const parsed = new URL(url, 'http://127.0.0.1');
      return queryApi(db, parsed.pathname, parsed.searchParams, { now, config: f.config, collecting: false });
    } });
    await page.settle();
    const buttons = page.get('ranges').querySelectorAll('button');
    assert.ok(page.get('ranges').classList.contains('month-view'));
    for (const button of buttons) {
      assert.equal(button.getAttribute('aria-checked'), 'false'); assert.equal(button.style.color, 'var(--secondary)');
    }
    await page.get('ranges').fire('keydown', { key: 'End' }); await page.settle();
    assert.equal(page.get('ranges').classList.contains('month-view'), false);
    assert.equal(buttons[2].getAttribute('aria-checked'), 'true'); assert.equal(buttons[2].style.color, 'var(--text)');
    assert.ok(buttons.slice(0, 2).every(button => button.style.color === 'var(--secondary)'));
    page.location.hash = '#month=2026-10'; await page.window.fire('hashchange'); await page.settle();
    assert.ok(buttons.every(button => button.style.color === 'var(--secondary)'));
    const css = fs.readFileSync(new URL('../dashboard/public/app.css', import.meta.url), 'utf8');
    assert.match(css, /#ranges:not\(\.month-view\) button\[aria-checked="true"\] \{ color:var\(--text\) \}/);
    assert.match(css, /#ranges\.month-view button \{ color:var\(--secondary\) \}/);
  } finally { db.close(); }
});
