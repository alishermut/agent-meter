import test from 'node:test';
import assert from 'node:assert/strict';
import { Dropdown } from '../dashboard/public/dropdown.js';
import { pageHarness } from './dashboard-dom-helpers.mjs';

function component(options = {}) {
  const page = pageHarness({ fetch() { throw new Error('This component test uses no data'); } });
  const document = page.document, window = page.window;
  const rect = { top: 100, bottom: 140, right: 900 };
  const decorate = node => {
    node.ownerDocument = document; node.scrollTop = 0; node.scrollHeight = 180; node.clientHeight = 180;
    node.offsetTop = 0; node.offsetHeight = 42;
    node.getBoundingClientRect = () => rect;
    node.contains = target => node === target || node.children.some(child => child.contains(target));
    node.removeEventListener = (name, callback) => node.listeners.set(name, (node.listeners.get(name) ?? []).filter(fn => fn !== callback));
    node.remove = () => { if (node.parent) node.parent.children.splice(node.parent.children.indexOf(node), 1); };
    return node;
  };
  const create = document.createElement;
  document.createElement = tag => decorate(create(tag));
  document.body = document.createElement('body'); document.defaultView = window;
  decorate(document); decorate(window); window.innerWidth = 1000; window.innerHeight = 800;
  const button = document.createElement('button'), chosen = [];
  const dropdown = new Dropdown(button, { label: 'Month', options: [
    { value: 'nov', label: 'November 2026 (so far)', buttonLabel: 'November 2026', detail: '459M', share: 1 },
    { value: 'oct', label: 'October 2026', detail: '44.9B', share: 100 },
    { value: 'disabled', label: 'Disabled', disabled: true },
    { value: 'sep', label: 'September 2026', detail: '34.1B', share: 76 }
  ], value: 'oct', onChange: value => chosen.push(value), ...options });
  return { dropdown, button, document, window, rect, chosen, page };
}

test('dropdown is a body portal with listbox announcements, selection, disabled skipping and focus return', async () => {
  const f = component(), { dropdown: d, button } = f;
  assert.equal(d.menu.parent, f.document.body); assert.equal(button.getAttribute('aria-haspopup'), 'listbox');
  assert.equal(button.getAttribute('aria-controls'), d.menu.id); assert.equal(d.menu.getAttribute('role'), 'listbox');
  assert.equal(d.nodes[1].getAttribute('aria-selected'), 'true');
  await button.fire('keydown', { key: 'ArrowDown' });
  assert.equal(button.getAttribute('aria-expanded'), 'true'); assert.equal(f.document.activeElement, d.menu);
  assert.equal(d.menu.getAttribute('aria-activedescendant'), d.nodes[1].id);
  await d.menu.fire('keydown', { key: 'ArrowDown' }); assert.equal(d.active, 3);
  await d.menu.fire('keydown', { key: 'Home' }); assert.equal(d.active, 0);
  await d.menu.fire('keydown', { key: 'End' }); assert.equal(d.active, 3);
  await d.menu.fire('keydown', { key: 'Enter' });
  assert.deepEqual(f.chosen, ['sep']); assert.equal(f.document.activeElement, button);
  assert.equal(d.menu.parent, f.document.body, 'closing keeps the menu in the DOM for its animation');
  assert.equal(d.menu.classList.contains('is-open'), false); assert.equal(d.menu.inert, true);
  assert.equal(button.getAttribute('aria-expanded'), 'false');
});

test('click, Space, ArrowUp, type-ahead, Escape, Tab and outside clicks follow the shared component contract', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 1000000 });
  const f = component({ value: null }), d = f.dropdown;
  await f.button.fire('keydown', { key: 'ArrowUp' }); assert.equal(d.active, 3);
  await d.menu.fire('keydown', { key: 'Escape' }); assert.equal(d.isOpen, false);
  await f.button.fire('keydown', { key: ' ' }); assert.equal(d.isOpen, true);
  await d.menu.fire('keydown', { key: 's' }); await d.menu.fire('keydown', { key: 'e' }); assert.equal(d.active, 3);
  d.choose(2); assert.equal(d.isOpen, true); assert.equal(f.chosen.length, 0);
  t.mock.timers.tick(800); // the type-ahead buffer has expired, so Space selects again
  await d.menu.fire('keydown', { key: ' ' }); assert.deepEqual(f.chosen, ['sep']);
  await f.button.fire('click'); assert.equal(d.isOpen, true);
  await d.menu.fire('keydown', { key: 'Tab' }); assert.equal(d.isOpen, false);
  await f.button.fire('click'); await f.document.fire('pointerdown', { target: f.document.body }); assert.equal(d.isOpen, false);
  await f.button.fire('keydown', { key: 'Enter' }); assert.equal(d.isOpen, true);
  await f.button.fire('click'); assert.equal(d.isOpen, false);
});

test('open portals reposition on scroll/resize and remove their listeners when closed', async () => {
  const f = component(), d = f.dropdown;
  await d.open(); assert.equal(d.menu.style.left, '600px');
  f.rect.top = 720; f.rect.bottom = 760;
  await f.window.fire('scroll'); assert.equal(d.menu.style.top, '534px');
  f.window.innerWidth = 280; await f.window.fire('resize'); assert.equal(d.menu.style.width, '264px');
  assert.equal(f.window.listeners.get('scroll').length, 1);
  d.close(); assert.equal(f.window.listeners.get('scroll').length, 0);
  d.setValue('absent', 'August 2025'); d.setOptions([]); assert.equal(d.label.textContent, 'August 2025');
  d.destroy(); assert.equal(f.document.body.children.length, 0);
});

test('closing aborts option loading and disabled buttons never open', async () => {
  let finish, signal;
  const f = component({ loadOptions: request => { signal = request.signal; return new Promise(resolve => { finish = resolve; }); } });
  const opening = f.dropdown.open(); f.dropdown.close(); assert.equal(signal.aborted, true);
  finish([]); await opening; assert.equal(f.dropdown.options.length, 4);
  f.button.disabled = true; await f.dropdown.open(); assert.equal(f.dropdown.isOpen, false);
});

test('Space is part of an active type-ahead search and only selects once the search buffer has expired', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 2000000 });
  const f = component({ value: null }), d = f.dropdown;
  await d.open();
  for (const key of 'september') await d.menu.fire('keydown', { key });
  assert.equal(d.active, 3);
  await d.menu.fire('keydown', { key: ' ' });
  assert.equal(f.chosen.length, 0, 'Space inside the search buffer must not select'); assert.equal(d.isOpen, true);
  assert.equal(d.query, 'september ');
  await d.menu.fire('keydown', { key: '2' }); assert.equal(d.query, 'september 2'); assert.equal(d.active, 3);
  // Once the buffer expires a fresh search starts, and a later Space selects.
  t.mock.timers.tick(1000);
  await d.menu.fire('keydown', { key: 'n' }); await d.menu.fire('keydown', { key: 'o' });
  assert.equal(d.active, 0);
  t.mock.timers.tick(1000);
  await d.menu.fire('keydown', { key: ' ' });
  assert.deepEqual(f.chosen, ['nov'], 'Space with no active search selects the active option');
});
