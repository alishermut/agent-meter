// DOM-free helpers are shared by the component and node:test.
export function nextEnabledIndex(options, current, direction = 1) {
  if (!options.length) return -1;
  const step = direction < 0 ? -1 : 1;
  let index = current >= 0 && current < options.length ? current : step > 0 ? -1 : 0;
  for (let count = 0; count < options.length; count++) {
    index = (index + step + options.length) % options.length;
    if (!options[index].disabled) return index;
  }
  return -1;
}
const searchText = text => String(text).normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLocaleLowerCase('en-US').trim();
export function typeaheadMatch(options, text, current = -1) {
  let query = searchText(text);
  if (!query) return -1;
  if (query.length > 1 && [...query].every(char => char === query[0])) query = query[0];
  const matches = index => !options[index].disabled && searchText(options[index].label).startsWith(query);
  if (query.length > 1 && current >= 0 && current < options.length && matches(current)) return current;
  for (let offset = 1; offset <= options.length; offset++) {
    const index = (Math.max(-1, current) + offset) % options.length;
    if (matches(index)) return index;
  }
  return -1;
}
export function dropdownPlacement(rect, size, viewport, gap = 6, padding = 8) {
  const width = Math.max(0, Math.min(size.width, viewport.width - padding * 2));
  const below = Math.max(0, viewport.height - rect.bottom - gap - padding);
  const above = Math.max(0, rect.top - gap - padding);
  const up = below < size.height && above > below;
  const maxHeight = Math.max(0, Math.min(up ? above : below, viewport.height - padding * 2));
  const height = Math.min(size.height, maxHeight);
  return {
    left: Math.max(padding, Math.min(rect.right - width, viewport.width - width - padding)),
    top: Math.max(padding, Math.min(up ? rect.top - gap - height : rect.bottom + gap, viewport.height - height - padding)),
    width, maxHeight, placement: up ? 'above' : 'below'
  };
}
export function dropdownPalette(dark, tokens = {}) {
  const defaults = dark ? {
    '--dropdown-surface': '#2B2B2B', '--text': '#FFFFFF', '--secondary': '#C2C2C2', '--border': '#303030',
    '--dropdown-hover': '#333333', '--selected': '#16314A', '--selected-text': '#4CC2FF', '--track': '#333333', '--accent': '#4CC2FF'
  } : {
    '--dropdown-surface': '#FFFFFF', '--text': '#1A1A1A', '--secondary': '#5B5B5B', '--border': '#E3E3E3',
    '--dropdown-hover': '#F0F0F0', '--selected': '#EAF2FB', '--selected-text': '#0A4677', '--track': '#E9E9E9', '--accent': '#0F6CBD'
  };
  const result = { ...defaults };
  for (const key of Object.keys(defaults)) {
    const value = String(key === '--dropdown-surface' ? tokens['--card'] || tokens[key] || '' : tokens[key] || '').trim();
    // All dashboard colours are opaque hex tokens. Reject transparent/alpha or
    // unresolved inherited values so a body portal always has a solid surface.
    if ((value.length === 4 || value.length === 7) && value.startsWith('#') && !/[^0-9a-f]/i.test(value.slice(1))) result[key] = value;
  }
  return result;
}

let sequence = 0;
export class Dropdown {
  constructor(button, { label = 'Choose', options = [], value = null, onChange = () => {}, loadOptions, onError = () => {} } = {}) {
    this.button = button; this.document = button.ownerDocument; this.window = this.document.defaultView;
    this.placeholder = label; this.value = value; this.onChange = onChange; this.loadOptions = loadOptions; this.onError = onError;
    this.isOpen = false; this.active = -1; this.query = ''; this.typedAt = 0;
    const element = (tag, className) => { const node = this.document.createElement(tag); node.className = className; return node; };
    this.element = element;
    this.label = element('span', 'dropdown-label');
    const chevron = element('span', 'dropdown-chevron'); chevron.setAttribute('aria-hidden', 'true');
    if (!button.getAttribute('type')) button.type = 'button';
    button.classList.add('dropdown-button'); button.replaceChildren(this.label, chevron);
    button.setAttribute('aria-haspopup', 'listbox'); button.setAttribute('aria-expanded', 'false');
    const portal = this.document.getElementById(button.getAttribute('aria-controls'));
    this.menu = portal?.getAttribute('role') === 'listbox' ? portal : element('div', 'dropdown-menu');
    this.menu.classList.add('dropdown-menu'); this.menu.id ||= 'dropdown-' + ++sequence;
    this.menu.tabIndex = 0; this.menu.setAttribute('role', 'listbox'); this.menu.setAttribute('aria-label', label);
    this.menu.setAttribute('aria-hidden', 'true'); this.menu.inert = true;
    button.setAttribute('aria-controls', this.menu.id); this.document.body.append(this.menu);
    this.buttonClick = () => this.isOpen ? this.close() : this.open();
    this.buttonKey = event => {
      if (['Enter', ' ', 'ArrowDown', 'ArrowUp'].includes(event.key)) {
        event.preventDefault(); this.open(event.key === 'ArrowUp' ? 'last' : 'first');
      }
    };
    this.menuKey = event => this.keydown(event);
    this.outside = event => { if (!button.contains(event.target) && !this.menu.contains(event.target)) this.close(); };
    this.reposition = () => this.position();
    this.media = this.window.matchMedia?.('(prefers-color-scheme: dark)');
    this.themeChanged = () => { if (this.isOpen) this.syncTheme(); };
    this.themeObserver = this.window.MutationObserver ? new this.window.MutationObserver(this.themeChanged) : null;
    button.addEventListener('click', this.buttonClick); button.addEventListener('keydown', this.buttonKey);
    this.menu.addEventListener('keydown', this.menuKey);
    this.setOptions(options); this.setValue(value); this.syncTheme();
  }
  syncTheme() {
    const style = this.window.getComputedStyle?.(this.button);
    const scheme = style?.colorScheme;
    const dark = scheme === 'dark' || scheme !== 'light' && Boolean(this.media?.matches);
    this.menu.style.colorScheme = dark ? 'dark' : 'light';
    const tokens = {};
    for (const key of ['--card', ...Object.keys(dropdownPalette(dark))]) tokens[key] = style?.getPropertyValue(key);
    for (const [key, value] of Object.entries(dropdownPalette(dark, tokens))) this.menu.style.setProperty(key, value);
  }
  setOptions(options) {
    this.options = options.map((option, index) => ({ ...option, value: String(option.value ?? index), label: String(option.label), disabled: Boolean(option.disabled) }));
    this.menu.replaceChildren(); this.nodes = [];
    for (const [index, option] of this.options.entries()) {
      const node = this.element('div', 'dropdown-option'); node.id = this.menu.id + '-option-' + index;
      node.setAttribute('role', 'option'); node.setAttribute('aria-disabled', String(option.disabled));
      const row = this.element('span', 'dropdown-option-row'), label = this.element('span', 'dropdown-option-label');
      label.textContent = option.label; row.append(label);
      if (option.detail !== undefined) { const detail = this.element('span', 'dropdown-option-detail'); detail.textContent = option.detail; row.append(detail); }
      node.append(row);
      if (Number.isFinite(option.share)) {
        const track = this.element('span', 'dropdown-share-track'), fill = this.element('span', 'dropdown-share-fill');
        fill.style.width = Math.max(0, Math.min(100, option.share)) + '%'; track.append(fill); node.append(track);
      }
      node.addEventListener('pointermove', () => { if (!option.disabled) this.setActive(index); });
      node.addEventListener('click', () => this.choose(index));
      this.nodes.push(node); this.menu.append(node);
    }
    if (!this.options.length) { const empty = this.element('div', 'dropdown-empty'); empty.textContent = 'No options available.'; this.menu.append(empty); }
    this.setValue(this.value);
    const selected = this.options.findIndex(option => option.value === this.value && !option.disabled);
    this.setActive(selected >= 0 ? selected : nextEnabledIndex(this.options, -1));
    if (this.isOpen) this.position();
  }
  setValue(value, label) {
    const normalized = value === null ? null : String(value);
    if (this.value !== normalized) this.valueLabel = undefined;
    this.value = normalized;
    if (label !== undefined) this.valueLabel = label;
    const selected = this.options.find(option => option.value === this.value);
    this.label.textContent = label ?? (selected ? selected.buttonLabel ?? selected.label : this.value !== null ? this.valueLabel ?? this.placeholder : this.placeholder);
    this.button.classList.toggle('is-selected', this.value !== null);
    for (const [index, option] of this.options.entries()) this.nodes[index].setAttribute('aria-selected', String(option.value === this.value));
  }
  setActive(index) {
    this.active = index;
    for (const [i, node] of this.nodes.entries()) node.classList.toggle('is-active', i === index);
    if (index < 0) { this.menu.removeAttribute('aria-activedescendant'); return; }
    const node = this.nodes[index]; this.menu.setAttribute('aria-activedescendant', node.id);
    if (this.isOpen) {
      if (node.offsetTop < this.menu.scrollTop) this.menu.scrollTop = node.offsetTop;
      else if (node.offsetTop + node.offsetHeight > this.menu.scrollTop + this.menu.clientHeight)
        this.menu.scrollTop = node.offsetTop + node.offsetHeight - this.menu.clientHeight;
    }
  }
  async open(edge = 'first') {
    if (this.button.disabled) return;
    if (this.isOpen) { this.menu.focus(); return; }
    this.isOpen = true; this.query = ''; this.typedAt = 0;
    this.syncTheme(); this.media?.addEventListener('change', this.themeChanged);
    for (let node = this.button; node && this.themeObserver; node = node.parentElement)
      this.themeObserver.observe(node, { attributes: true, attributeFilter: ['class', 'style', 'data-theme'] });
    this.button.setAttribute('aria-expanded', 'true'); this.menu.setAttribute('aria-hidden', 'false'); this.menu.inert = false;
    this.position(); this.menu.classList.add('is-open'); this.menu.focus();
    this.document.addEventListener('pointerdown', this.outside, true);
    this.window.addEventListener('resize', this.reposition); this.window.addEventListener('scroll', this.reposition, true);
    this.window.visualViewport?.addEventListener('resize', this.reposition);
    this.window.visualViewport?.addEventListener('scroll', this.reposition);
    const activate = () => {
      const selected = this.options.findIndex(option => option.value === this.value && !option.disabled);
      this.setActive(selected >= 0 ? selected : nextEnabledIndex(this.options, -1, edge === 'last' ? -1 : 1));
    };
    activate();
    if (this.loadOptions) {
      const request = new AbortController(); this.request = request;
      try {
        const options = await this.loadOptions({ signal: request.signal });
        if (!request.signal.aborted) { this.setOptions(options); activate(); }
      } catch (error) {
        if (!request.signal.aborted) this.onError(error);
      } finally { if (this.request === request) this.request = null; }
    }
  }
  close({ focus = false } = {}) {
    if (!this.isOpen) return;
    this.isOpen = false; this.request?.abort(); this.request = null;
    this.media?.removeEventListener('change', this.themeChanged); this.themeObserver?.disconnect();
    this.button.setAttribute('aria-expanded', 'false'); this.menu.setAttribute('aria-hidden', 'true');
    this.menu.inert = true; this.menu.classList.toggle('is-open', false);
    this.document.removeEventListener('pointerdown', this.outside, true);
    this.window.removeEventListener('resize', this.reposition); this.window.removeEventListener('scroll', this.reposition, true);
    this.window.visualViewport?.removeEventListener('resize', this.reposition);
    this.window.visualViewport?.removeEventListener('scroll', this.reposition);
    if (focus) this.button.focus();
  }
  position() {
    const placement = dropdownPlacement(this.button.getBoundingClientRect(), { width: 300, height: Math.max(40, this.menu.scrollHeight) },
      { width: this.window.innerWidth, height: this.window.innerHeight });
    this.menu.style.left = placement.left + 'px'; this.menu.style.top = placement.top + 'px';
    this.menu.style.width = placement.width + 'px'; this.menu.style.maxHeight = placement.maxHeight + 'px';
    this.menu.style.setProperty('--dropdown-slide', placement.placement === 'above' ? '4px' : '-4px');
  }
  choose(index) {
    const option = this.options[index];
    if (!option || option.disabled) return;
    this.setValue(option.value); this.close({ focus: true }); this.onChange(option.value, option);
  }
  keydown(event) {
    const key = event.key;
    // While a type-ahead search is in progress a space belongs to the search ("New York"), not to selection.
    const searching = key === ' ' && this.query !== '' && Date.now() - this.typedAt <= 700;
    if (['ArrowDown', 'ArrowUp', 'Home', 'End', 'Enter', ' ', 'Escape'].includes(key)) event.preventDefault();
    if (key === 'Escape') this.close({ focus: true });
    else if (key === 'Tab') this.close({ focus: true });
    else if (key === 'Enter' || (key === ' ' && !searching)) this.choose(this.active);
    else if (key === 'Home' || key === 'End') this.setActive(nextEnabledIndex(this.options, -1, key === 'End' ? -1 : 1));
    else if (key === 'ArrowDown' || key === 'ArrowUp') this.setActive(nextEnabledIndex(this.options, this.active, key === 'ArrowUp' ? -1 : 1));
    else if (key.length === 1 && !event.ctrlKey && !event.altKey && !event.metaKey) {
      event.preventDefault(); const now = Date.now(); this.query = now - this.typedAt > 700 ? key : this.query + key; this.typedAt = now;
      const match = typeaheadMatch(this.options, this.query, this.active); if (match >= 0) this.setActive(match);
    }
  }
  destroy() {
    this.close(); this.button.removeEventListener('click', this.buttonClick); this.button.removeEventListener('keydown', this.buttonKey);
    this.menu.removeEventListener('keydown', this.menuKey); this.menu.remove();
  }
}
