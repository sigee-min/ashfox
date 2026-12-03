/**
 * HUD uikit: small generic DOM primitives for widgets and menus. No gameplay: each
 * primitive renders a plain model and reports clicks through `emit(action, payload)`.
 * Every primitive returns `{ el, update(model), dispose() }`. Styles live in hudCss.js.
 *
 * `createUikit({ doc, emit, S })` binds the primitives to a document and an emitter.
 * The pure helpers (`radialIndex`, `radialPick`, `sectorPos`, `barRatio`) carry the logic
 * that tests and kit bindings share without a DOM.
 */

const TAU = Math.PI * 2;
const isNum = (v) => typeof v === 'number' && Number.isFinite(v);
const text = (v) => (v === undefined || v === null ? '' : String(v));

/** 0..1 fill ratio of `value / max` (0 when max is not positive). */
export const barRatio = (value, max) => {
  const m = Number(max);
  const v = Number(value);
  if (!(m > 0) || !Number.isFinite(v)) return 0;
  return v <= 0 ? 0 : v >= m ? 1 : v / m;
};

/** Sector index from a look/stick delta (screen y down), clockwise from up; -1 in the deadzone. */
export const radialIndex = (count, dx, dy, dead = 0.35) => {
  const n = Math.floor(Number(count));
  if (!(n > 0) || !(Math.hypot(Number(dx) || 0, Number(dy) || 0) >= dead)) return -1;
  let a = Math.atan2(Number(dx) || 0, -(Number(dy) || 0));
  if (a < 0) a += TAU;
  return Math.round(a / (TAU / n)) % n;
};

/**
 * Active sector id for a radial model: a digit key (1-based) wins over a delta.
 * Disabled sectors never pick. Returns `null` when nothing is selected.
 */
export const radialPick = ({ sectors = [], dx = 0, dy = 0, key = 0, dead = 0.35 } = {}) => {
  const k = Math.floor(Number(key));
  const i = k > 0 ? k - 1 : radialIndex(sectors.length, dx, dy, dead);
  const s = sectors[i];
  return s && !s.disabled ? s.id : null;
};

/** Pixel offset of sector `i` of `n` on a ring of radius `r`, clockwise from up. */
export const sectorPos = (i, n, r) => {
  const a = (i / Math.max(1, n)) * TAU;
  return { x: Math.sin(a) * r, y: -Math.cos(a) * r };
};

export const createUikit = ({ doc, emit = () => {}, S = {} } = {}) => {
  if (!doc) throw new Error('uikit needs a document');
  const el = (tag, cls, parent, value) => {
    const node = doc.createElement(tag);
    if (cls) node.className = cls;
    if (value !== undefined) node.textContent = text(value);
    parent?.appendChild(node);
    return node;
  };
  const clear = (node) => {
    while (node.firstChild) node.removeChild(node.firstChild);
  };
  const btn = (parent, cls, label, onClick) => {
    const b = el('button', cls, parent, label);
    b.type = 'button';
    b.addEventListener('click', onClick);
    return b;
  };
  /** Keeps focus on the button with the same `data-key` across a rebuild. */
  const keepFocus = (root, rebuild) => {
    const active = doc.activeElement;
    const key = root.contains?.(active) ? active?.dataset?.key : undefined;
    rebuild();
    if (key === undefined) return;
    for (const b of root.querySelectorAll?.('button') || []) {
      if (b.dataset.key === key && !b.disabled) {
        b.focus?.({ preventScroll: true });
        return;
      }
    }
  };
  const done = (node, update, extra = {}) => ({
    el: node,
    update,
    dispose() {
      node.remove?.();
    },
    ...extra,
  });

  /** Titled glass panel with optional tabs; children go into `.body`. Action `tab({id})`. */
  const panel = ({ title = '', tabs = null } = {}) => {
    const root = el('section', 'afx-ui-panel afx-glass');
    const head = el('h3', '', root, title);
    const tabRow = el('div', 'afx-ui-tabs', root);
    const body = el('div', 'afx-ui-body', root);
    const update = (m = {}) => {
      if (m.title !== undefined) head.textContent = text(m.title);
      const list = m.tabs ?? tabs;
      tabRow.hidden = !list?.length;
      keepFocus(tabRow, () => {
        clear(tabRow);
        for (const t of list || []) {
          const b = btn(
            tabRow,
            `afx-ui-tab${t.id === m.tab ? ' is-on' : ''}`,
            t.label ?? t.id,
            () => emit('tab', { id: t.id }),
          );
          b.dataset.key = `tab:${t.id}`;
        }
      });
    };
    update({ title, tabs });
    return done(root, update, { body });
  };

  /** Card grid: `{ cards: [{id,title,sub,price,badge,disabled,icon}], footer }`. Action `pick({id})`. */
  const cardGrid = ({ cols = 3 } = {}) => {
    const root = el('div', '');
    const grid = el('div', 'afx-ui-grid', root);
    grid.style.setProperty?.('--cols', String(cols));
    const foot = el('div', 'afx-ui-foot', root);
    const byId = new Map();
    const fill = (b, c) => {
      clear(b);
      if (c.badge) el('span', 'afx-ui-badge', b, c.badge);
      if (c.icon) el('span', 'afx-ui-icon', b, c.icon);
      el('b', '', b, c.title ?? c.id);
      if (c.sub) el('small', '', b, c.sub);
      if (c.price !== undefined && c.price !== null) el('span', 'afx-ui-price', b, c.price);
      b.disabled = Boolean(c.disabled);
    };
    const update = (m = {}) => {
      const cards = Array.isArray(m?.cards) ? m.cards : [];
      const seen = new Set();
      // A focused card that becomes disabled (hired, unaffordable) would drop focus to the
      // page; hand it to the nearest enabled card (or another button of the panel) instead.
      const had = doc.activeElement;
      const was = had && [...byId.values()].includes(had) && !had.disabled ? had : null;
      cards.forEach((c, i) => {
        const id = String(c.id);
        seen.add(id);
        let b = byId.get(id);
        if (!b) {
          b = btn(grid, 'afx-ui-card', '', () => emit('pick', { id: c.id }));
          b.dataset.key = id;
          byId.set(id, b);
        }
        fill(b, c);
        if (grid.children[i] !== b) grid.insertBefore(b, grid.children[i] ?? null);
      });
      for (const [id, b] of byId) {
        if (seen.has(id)) continue;
        b.remove();
        byId.delete(id);
      }
      foot.textContent = text(m?.footer);
      foot.hidden = !m?.footer;
      if (was && (was.disabled || !was.isConnected)) {
        const list = [...grid.children];
        const i = list.indexOf(was);
        const next =
          list.slice(i + 1).find((b) => !b.disabled) ??
          list
            .slice(0, Math.max(0, i))
            .reverse()
            .find((b) => !b.disabled) ??
          root.parentElement?.closest?.('.afx-ui-panel')?.querySelector?.('button:not([disabled])');
        next?.focus?.({ preventScroll: true });
      }
    };
    return done(root, update);
  };

  /** Command radial: `{ sectors: [{id,label,disabled}], active }`. Selection is the model's. */
  const radial = ({ sectors = [], radius = 82 } = {}) => {
    const root = el('div', 'afx-ui-radial');
    let nodes = [];
    let ids = '';
    const update = (m = {}) => {
      const list = Array.isArray(m?.sectors) ? m.sectors : sectors;
      const sig = list.map((s) => `${s.id}|${s.label ?? ''}`).join(',');
      if (sig !== ids) {
        clear(root);
        ids = sig;
        nodes = list.map((s, i) => {
          const node = el('div', 'afx-ui-sector', root, s.label ?? s.id);
          const p = sectorPos(i, list.length, radius);
          node.style.transform = `translate(${p.x.toFixed(1)}px,${p.y.toFixed(1)}px)`;
          return node;
        });
      }
      list.forEach((s, i) => {
        nodes[i].classList.toggle('is-on', s.id === m?.active);
        nodes[i].classList.toggle('is-off', Boolean(s.disabled));
      });
    };
    update({ sectors });
    return done(root, update);
  };

  /** Interact chip: `{ key: 'E', text }`; a null model hides it. */
  const prompt = () => {
    const root = el('div', 'afx-ui-prompt afx-glass');
    const key = el('span', 'afx-key', root, 'E');
    const label = el('span', '', root, '');
    const update = (m) => {
      root.hidden = !m;
      if (!m) return;
      key.textContent = text(m.key ?? 'E');
      label.textContent = text(m.text);
    };
    update(null);
    return done(root, update);
  };

  /** Labelled bar: `{ value, max, label }`. */
  const meter = () => {
    const root = el('div', 'afx-ui-meter');
    const row = el('div', 'afx-row', root);
    const label = el('span', 'afx-lbl', row, '');
    const val = el('b', '', row, '');
    const track = el('div', 'afx-bar thin', root);
    const fill = el('i', 'afx-fill', track);
    const update = (m = {}) => {
      label.textContent = text(m?.label);
      val.textContent = isNum(m?.value) ? String(Math.ceil(m.value)) : '';
      fill.style.transform = `scaleX(${barRatio(m?.value, m?.max).toFixed(4)})`;
    };
    update({});
    return done(root, update);
  };

  /** Rows of cells with buttons: `{ rows: [{id, cells, actions: [{action,label,primary}]}] }`. */
  const list = () => {
    const root = el('ul', 'afx-ui-list');
    const update = (m = {}) =>
      keepFocus(root, () => {
        clear(root);
        for (const r of m?.rows || []) {
          const li = el('li', 'afx-ui-row', root);
          for (const c of r.cells || []) el('span', '', li, c);
          for (const a of r.actions || []) {
            const cls = `afx-btn${a.primary ? ' primary' : ''}`;
            const b = btn(li, cls, a.label ?? S[a.action] ?? a.action, () =>
              emit(a.action, { id: r.id, ...(a.payload || {}) }),
            );
            b.dataset.key = `${r.id}:${a.action}`;
            b.disabled = Boolean(a.disabled);
          }
        }
      });
    return done(root, update);
  };

  /** Label/value cells: `{ rows: [{label, value}] }`. */
  const statTable = () => {
    const root = el('div', 'afx-stats');
    const update = (m = {}) => {
      clear(root);
      for (const r of m?.rows || []) {
        const cell = el('div', 'afx-stat', root);
        el('span', 'afx-lbl', cell, r.label);
        el('b', '', cell, r.value);
      }
    };
    return done(root, update);
  };

  /** Small bar, optionally screen-positioned: `{ value, max, x?, y?, visible? }`. */
  const bar = () => {
    const root = el('div', 'afx-ui-wbar');
    const track = el('div', 'afx-bar', root);
    const fill = el('i', 'afx-fill', track);
    const update = (m = {}) => {
      root.hidden = m?.visible === false;
      if (isNum(m?.x) && isNum(m?.y)) {
        root.style.left = `${m.x.toFixed(1)}px`;
        root.style.top = `${m.y.toFixed(1)}px`;
      }
      fill.style.transform = `scaleX(${barRatio(m?.value, m?.max).toFixed(4)})`;
    };
    update({});
    return done(root, update);
  };

  /** Dots: `{ count, on }`. */
  const pips = () => {
    const root = el('div', 'afx-ui-pips');
    const update = (m = {}) => {
      const n = Math.max(0, Math.min(64, Math.floor(Number(m?.count) || 0)));
      while (root.children.length > n) root.lastChild.remove();
      while (root.children.length < n) el('i', '', root);
      const on = Math.floor(Number(m?.on) || 0);
      for (let i = 0; i < n; i += 1) root.children[i].classList.toggle('is-on', i < on);
    };
    return done(root, update);
  };

  return { panel, cardGrid, radial, prompt, meter, list, statTable, bar, pips, el };
};
