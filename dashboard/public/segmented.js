// Shared radio-group input and sliding highlight for date ranges and machines.
export function segmentKey(index, length, key) {
  if (key === 'Home') return 0;
  if (key === 'End') return length - 1;
  return (index + (['ArrowRight', 'ArrowDown'].includes(key) ? 1 : length - 1)) % length;
}
export class Segmented {
  constructor(root, { attribute, onChange, pill = root.querySelector('[aria-hidden="true"]'),
    createObserver = callback => new ResizeObserver(callback), requestFrame = callback => requestAnimationFrame(callback) }) {
    this.root = root; this.attribute = attribute; this.onChange = onChange;
    this.pill = pill; this.requestFrame = requestFrame;
    root.classList.add('segmented'); this.pill.classList.add('segment-pill');
    root.addEventListener('click', event => {
      const button = event.target.closest('button');
      if (button && this.buttons().includes(button)) this.change(button);
    });
    root.addEventListener('keydown', event => {
      if (!['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End'].includes(event.key)) return;
      const buttons = this.buttons(); if (!buttons.length) return;
      event.preventDefault();
      const checked = buttons.findIndex(b => b.getAttribute('aria-checked') === 'true');
      const index = Math.max(0, checked < 0 ? buttons.findIndex(b => b.tabIndex === 0) : checked);
      const button = buttons[segmentKey(index, buttons.length, event.key)];
      this.change(button); button.focus();
    });
    this.observer = createObserver(() => this.position()); this.observer.observe(root);
  }
  buttons() { return [...this.root.querySelectorAll('button')]; }
  value(button) {
    const key = this.attribute.slice(5).replace(/-([a-z])/g, (_match, letter) => letter.toUpperCase());
    return button.getAttribute(this.attribute) ?? button.dataset[key];
  }
  change(button) { this.select(this.value(button)); this.onChange(this.value(button)); }
  select(value) {
    for (const button of this.buttons()) {
      const selected = this.value(button) === value;
      button.setAttribute('aria-checked', String(selected)); button.tabIndex = selected ? 0 : -1;
    }
    this.position();
  }
  position() {
    const chosen = this.buttons().find(b => b.getAttribute('aria-checked') === 'true');
    if (!chosen || !chosen.offsetWidth) return;
    this.pill.style.left = chosen.offsetLeft + 'px'; this.pill.style.width = chosen.offsetWidth + 'px';
    if (!this.root.classList.contains('ready')) this.requestFrame(() => this.requestFrame(() => this.root.classList.add('ready')));
  }
}
