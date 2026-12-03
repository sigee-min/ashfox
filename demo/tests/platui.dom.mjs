/**
 * Tiny fake DOM for platui.test.mjs: elements with children, classes, attributes,
 * listeners, focus and a small selector subset ('tag', '.cls', ':not([disabled])').
 * Just enough for the HUD, widget host and uikit; not a general DOM.
 */

export class FakeTarget {
  constructor() {
    this.ls = [];
  }
  addEventListener(type, fn, opts) {
    this.ls.push({ type, fn, capture: opts === true || Boolean(opts?.capture) });
  }
  removeEventListener(type, fn, opts) {
    const capture = opts === true || Boolean(opts?.capture);
    this.ls = this.ls.filter((l) => !(l.type === type && l.fn === fn && l.capture === capture));
  }
  dispatch(type, init = {}) {
    const e = {
      type,
      target: this,
      stopped: false,
      prevented: false,
      preventDefault() {
        this.prevented = true;
      },
      stopPropagation() {},
      stopImmediatePropagation() {
        this.stopped = true;
      },
      ...init,
    };
    for (const l of [...this.ls]) {
      if (l.type !== type) continue;
      l.fn(e);
      if (e.stopped) break;
    }
    return e;
  }
}

const matches = (node, sel) => {
  const m = /^([a-z0-9]*)((?:\.[\w-]+)*)(:not\(\[disabled\]\))?$/i.exec(sel.trim());
  if (!m) throw new Error(`fake DOM selector ${sel}`);
  const [, tag, cls, notDisabled] = m;
  if (tag && node.tagName !== tag.toUpperCase()) return false;
  for (const c of cls.split('.').filter(Boolean)) if (!node.classList.contains(c)) return false;
  return !(notDisabled && node.disabled);
};

class FakeEl extends FakeTarget {
  constructor(doc, tag) {
    super();
    this.ownerDocument = doc;
    this.tagName = tag.toUpperCase();
    this.children = [];
    this.parentNode = null;
    this.className = '';
    this.dataset = {};
    this.attrs = {};
    this.hidden = false;
    this.disabled = false;
    this.ownText = '';
    this.style = { setProperty: (k, v) => (this.style[k] = v) };
    const self = this;
    this.classList = {
      list: () => self.className.split(/\s+/).filter(Boolean),
      contains: (c) => self.classList.list().includes(c),
      add: (c) => !self.classList.contains(c) && (self.className = `${self.className} ${c}`.trim()),
      remove: (c) =>
        (self.className = self.classList
          .list()
          .filter((x) => x !== c)
          .join(' ')),
      toggle: (c, on = !self.classList.contains(c)) => {
        if (on) self.classList.add(c);
        else self.classList.remove(c);
        return on;
      },
    };
  }
  get firstChild() {
    return this.children[0] ?? null;
  }
  get lastChild() {
    return this.children[this.children.length - 1] ?? null;
  }
  get isConnected() {
    let n = this;
    while (n.parentNode) n = n.parentNode;
    return n === this.ownerDocument.documentElement;
  }
  get offsetWidth() {
    return 1;
  }
  get textContent() {
    return this.ownText + this.children.map((c) => c.textContent).join('');
  }
  set textContent(v) {
    for (const c of this.children) c.parentNode = null;
    this.children = [];
    this.ownText = String(v);
  }
  set innerHTML(v) {
    this.textContent = '';
    this.html = String(v);
  }
  insertAdjacentHTML() {}
  appendChild(c) {
    return this.insertBefore(c, null);
  }
  insertBefore(c, ref) {
    c.parentNode?.removeChild(c);
    const i = ref ? this.children.indexOf(ref) : -1;
    if (i < 0) this.children.push(c);
    else this.children.splice(i, 0, c);
    c.parentNode = this;
    return c;
  }
  prepend(c) {
    return this.insertBefore(c, this.children[0] ?? null);
  }
  removeChild(c) {
    const i = this.children.indexOf(c);
    if (i >= 0) this.children.splice(i, 1);
    c.parentNode = null;
    return c;
  }
  remove() {
    this.parentNode?.removeChild(this);
  }
  contains(n) {
    for (let x = n; x; x = x.parentNode) if (x === this) return true;
    return false;
  }
  closest(sel) {
    for (let x = this; x; x = x.parentNode) if (sel.split(',').some((s) => safe(x, s))) return x;
    return null;
  }
  setAttribute(k, v) {
    this.attrs[k] = String(v);
  }
  getAttribute(k) {
    return this.attrs[k] ?? null;
  }
  all() {
    return this.children.flatMap((c) => [c, ...c.all()]);
  }
  querySelectorAll(sel) {
    return this.all().filter((n) => matches(n, sel));
  }
  querySelector(sel) {
    return this.querySelectorAll(sel)[0] ?? null;
  }
  focus() {
    this.ownerDocument.activeElement = this;
  }
  blur() {
    if (this.ownerDocument.activeElement === this) this.ownerDocument.activeElement = null;
  }
  click() {
    if (!this.disabled) this.dispatch('click');
  }
}
const safe = (node, sel) => {
  try {
    return matches(node, sel);
  } catch {
    return false;
  }
};

export const fakeDocument = () => {
  const doc = { activeElement: null };
  doc.createElement = (tag) => new FakeEl(doc, tag);
  doc.documentElement = doc.createElement('html');
  doc.head = doc.documentElement.appendChild(doc.createElement('head'));
  doc.body = doc.documentElement.appendChild(doc.createElement('body'));
  const win = new FakeTarget();
  win.getComputedStyle = () => ({ position: 'relative' });
  doc.defaultView = win;
  return doc;
};

export const fakeHost = () => {
  const doc = fakeDocument();
  const host = doc.body.appendChild(doc.createElement('div'));
  return { doc, host, win: doc.defaultView };
};

export const fakeInput = () => {
  const calls = [];
  return {
    calls,
    enabled: true,
    locked: true,
    setEnabled(on) {
      calls.push(['setEnabled', on]);
      this.enabled = Boolean(on);
      if (!on) this.locked = false;
    },
    unlock() {
      calls.push(['unlock']);
      this.locked = false;
    },
    isLocked() {
      return this.locked;
    },
  };
};
