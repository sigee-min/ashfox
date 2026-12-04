/**
 * Widget host: mounts game widgets into HUD slots, routes view models to them, keeps a
 * modal stack and arbitrates input. A widget def is plain data plus `build`:
 *
 *   { id, slot, modal, pausesGame, captures, keys, heavy,
 *     build(el, ui) -> { update(model), focus?(), dispose() } }
 *
 * `ui = { kit, S, emit(action, payload), project, reducedMotion }`. Data flows one way:
 * `update(view.widgets)` feeds each widget's `update(model)` (hash-diffed; heavy widgets at
 * most 10 Hz); clicks and keys leave through `onAction(fn(widgetId, action, payload))`.
 * A modal open unlocks the pointer and disables gameplay input; closing the last modal
 * restores it. Esc (or a def key mapped to 'close') closes the top modal before the
 * session's own Esc handling sees the key.
 */

import { createUikit } from './uikit.js';
import { resolveHudStrings } from './hud.js';

const HEAVY_MS = 100;
const noop = () => {};
const sysNow = () => (typeof performance !== 'undefined' ? performance.now() : 0);
let opaque = 0;

/** Stable hash of a widget model (key order as written; functions ignored). */
export const modelHash = (model) => {
  if (model === undefined) return 'u';
  try {
    return JSON.stringify(model, (k, v) => (typeof v === 'function' ? undefined : v)) ?? 'u';
  } catch {
    opaque += 1;
    return `x${opaque}`; // unserialisable (cyclic): always treated as changed
  }
};

const checkDef = (def) => {
  if (!def || typeof def.id !== 'string' || !def.id) throw new Error('Widget needs an id');
  if (typeof def.build !== 'function') throw new Error(`Widget ${def.id} needs build()`);
};

const fireAll = (listeners, id, action, payload) => {
  for (const fn of [...listeners]) {
    try {
      fn(id, action, payload);
    } catch (err) {
      console.error('[widgets] action listener failed', err);
    }
  }
};

/** Same API without a DOM. Records mounts, opens, closes and actions; `emit` drives actions. */
export const createNullWidgets = () => {
  const listeners = new Set();
  const defs = new Map();
  const stack = [];
  const api = {
    mounted: [],
    opened: [],
    closed: [],
    actions: [],
    models: {},
    mount(def) {
      checkDef(def);
      defs.set(def.id, def);
      api.mounted.push(def.id);
      return {
        id: def.id,
        el: null,
        update: (m) => (api.models[def.id] = m),
        open: (m) => api.open(def.id, m),
        close: () => api.close(def.id),
        isOpen: () => api.isOpen(def.id),
        dispose: () => api.unmount(def.id),
      };
    },
    unmount(id) {
      defs.delete(id);
      api.close(id);
    },
    open(id, model) {
      if (!defs.has(id) || api.isOpen(id)) return false;
      if (model !== undefined) api.models[id] = model;
      if (defs.get(id).modal) stack.push(id);
      api.opened.push(id);
      return true;
    },
    close(id) {
      const i = stack.indexOf(id);
      if (i < 0) return false;
      stack.splice(i, 1);
      api.closed.push(id);
      return true;
    },
    isOpen: (id) => stack.includes(id),
    top: () => stack[stack.length - 1] ?? null,
    pausing: () => stack.some((id) => defs.get(id)?.pausesGame),
    update(view) {
      for (const id of defs.keys()) if (view?.[id] !== undefined) api.models[id] = view[id];
    },
    pad: noop,
    onAction(fn) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    emit(id, action, payload) {
      api.actions.push([id, action, payload]);
      if (action === 'close') api.close(id);
      fireAll(listeners, id, action, payload);
    },
    dispose() {
      listeners.clear();
      defs.clear();
      stack.length = 0;
    },
  };
  return api;
};

/**
 * @param {object} o
 * @param {object} o.hud           real HUD (needs `slot`); otherwise null widgets
 * @param {object} [o.input]       live input (setEnabled/unlock/isLocked/enabled)
 * @param {object} [o.strings]     def strings ({en,ko} or flat)
 * @param {string} [o.lang]
 * @param {boolean} [o.reducedMotion]
 * @param {Function} [o.project]   world position -> {x, y, visible} | null
 * @param {Function} [o.now]       ms clock for the heavy throttle (default performance.now)
 * @param {EventTarget} [o.keyTarget]  where Esc/def keys are captured (default the window)
 */
export const createWidgets = (o = {}) => {
  const { hud, input = null, lang = 'en', reducedMotion = false } = o;
  const modalSlot = hud?.slot?.('modal');
  const doc = modalSlot?.ownerDocument ?? null;
  if (!doc) return createNullWidgets();
  const now = o.now ?? sysNow;
  const project = o.project ?? (() => null);
  const keyTarget = o.keyTarget ?? doc.defaultView ?? null;
  const S = resolveHudStrings(o.strings, lang);
  const listeners = new Set();
  const mounted = new Map(); // id -> { def, el, inst, hash, pending, at, open }
  const stack = [];
  let saved = null; // input state before the first modal opened
  let disposed = false;

  const fire = (id, action, payload) => {
    if (disposed) return;
    if (action === 'close') close(id);
    fireAll(listeners, id, action, payload);
  };

  const apply = (w, model, force = false) => {
    const hash = modelHash(model);
    if (!force && hash === w.hash) return;
    w.hash = hash;
    w.pending = undefined;
    w.at = now();
    try {
      w.inst.update?.(model);
    } catch (err) {
      console.warn(`[widgets] ${w.def.id} update failed`, err);
    }
  };

  /** Enabled buttons of a widget in DOM order. */
  const buttonsOf = (w) => [...(w.el.querySelectorAll?.('button:not([disabled])') ?? [])];

  const focusWidget = (w) => {
    if (w.inst.focus) return w.inst.focus();
    // Content first (a tab row is reached by LB/RB or by moving up), else any button.
    const list = buttonsOf(w);
    const first = list.find((b) => !b.classList?.contains?.('afx-ui-tab')) ?? list[0];
    first?.focus?.({ preventScroll: true });
  };

  const DIRS = { up: [0, -1], down: [0, 1], left: [-1, 0], right: [1, 0] };

  /**
   * Moves focus to the nearest enabled button in direction `dir` (on-screen rects; DOM
   * order when the layout has no geometry). Nothing focused yet: the first button.
   */
  const moveFocus = (w, dir) => {
    const list = buttonsOf(w);
    if (!list.length) return;
    const cur = doc.activeElement;
    const i = list.indexOf(cur);
    if (i < 0) return focusWidget(w);
    const rect = (b) => b.getBoundingClientRect?.() ?? null;
    const c = rect(cur);
    const [vx, vy] = DIRS[dir];
    let best = null;
    let bestScore = Infinity;
    if (c && (c.width || c.height)) {
      const cx = c.left + c.width / 2;
      const cy = c.top + c.height / 2;
      for (const b of list) {
        const r = rect(b);
        if (b === cur || !r) continue;
        const dx = r.left + r.width / 2 - cx;
        const dy = r.top + r.height / 2 - cy;
        const along = dx * vx + dy * vy;
        if (along <= 1) continue;
        const score = along + 2 * Math.abs(dx * vy - dy * vx);
        if (score < bestScore) [best, bestScore] = [b, score];
      }
    }
    if (!best) {
      const step = vx + vy > 0 ? 1 : -1;
      best = list[(i + step + list.length) % list.length];
    }
    best?.focus?.({ preventScroll: true });
  };

  /** LB/RB: clicks the previous/next tab of the widget's tab row (wrapping). */
  const cycleTab = (w, step) => {
    const tabs = [...(w.el.querySelectorAll?.('.afx-ui-tab') ?? [])];
    if (tabs.length < 2) return;
    const i = Math.max(
      0,
      tabs.findIndex((t) => t.classList?.contains?.('is-on')),
    );
    tabs[(i + step + tabs.length) % tabs.length].click?.();
  };

  const captureInput = () => {
    saved = { enabled: Boolean(input?.enabled ?? true) };
    input?.unlock?.();
    input?.setEnabled?.(false);
    hud.setModal?.(true);
  };

  const releaseInput = () => {
    hud.setModal?.(false);
    const prev = saved;
    saved = null;
    // A session menu (pause, end) that opened meanwhile owns input; it re-enables later.
    if (prev?.enabled && !hud.menu) input?.setEnabled?.(true);
  };

  function open(id, model) {
    const w = mounted.get(id);
    if (!w || disposed || w.open) return false;
    w.open = true;
    w.el.hidden = false;
    if (model !== undefined) apply(w, model, true);
    else if (w.pending !== undefined) apply(w, w.pending, true);
    if (w.def.modal) {
      if (!stack.length) captureInput();
      stack.push(id);
      focusWidget(w);
    }
    return true;
  }

  function close(id) {
    const w = mounted.get(id);
    if (!w || !w.open) return false;
    w.open = false;
    w.el.hidden = true;
    const i = stack.indexOf(id);
    if (i >= 0) {
      stack.splice(i, 1);
      if (w.el.contains?.(doc.activeElement)) doc.activeElement.blur?.();
      if (!stack.length) releaseInput();
      else focusWidget(mounted.get(stack[stack.length - 1]));
    }
    return true;
  }

  const unmount = (id) => {
    const w = mounted.get(id);
    if (!w) return;
    close(id);
    mounted.delete(id);
    try {
      w.inst.dispose?.();
    } catch (err) {
      console.warn(`[widgets] ${id} dispose failed`, err);
    }
    w.el.remove?.();
  };

  const mount = (def) => {
    checkDef(def);
    if (disposed) throw new Error('Widget host disposed');
    if (mounted.has(def.id)) unmount(def.id);
    const parent = hud.slot(def.modal ? 'modal' : def.slot) ?? hud.slot('center');
    const el = doc.createElement('div');
    el.className = `afx-w${def.modal ? ' is-modal' : ''}`;
    el.dataset.widget = def.id;
    if (def.modal) {
      el.setAttribute('role', 'dialog');
      el.setAttribute('aria-modal', 'true');
    }
    el.hidden = Boolean(def.modal);
    parent.appendChild(el);
    const emit = (action, payload) => fire(def.id, action, payload);
    const kit = createUikit({ doc, emit, S });
    const ui = { kit, S, emit, project, reducedMotion };
    const inst = def.build(el, ui) || {};
    const w = { def, el, inst, hash: undefined, pending: undefined, at: -Infinity };
    w.open = !def.modal;
    mounted.set(def.id, w);
    return {
      id: def.id,
      el,
      update: (m) => apply(w, m),
      open: (m) => open(def.id, m),
      close: () => close(def.id),
      isOpen: () => w.open,
      dispose: () => unmount(def.id),
    };
  };

  const update = (view = {}) => {
    if (disposed) return;
    const t = now();
    for (const w of mounted.values()) {
      const model = view?.[w.def.id] !== undefined ? view[w.def.id] : w.pending;
      if (model === undefined) continue;
      if (!w.open || (w.def.heavy && t - w.at < HEAVY_MS)) {
        w.pending = modelHash(model) !== w.hash ? model : undefined;
        continue;
      }
      apply(w, model);
    }
  };

  /** Keys while a modal is on top and no session menu is up: def keys, then Esc → close. */
  const onKey = (e) => {
    const id = stack[stack.length - 1];
    if (!id || hud.menu || e.repeat) return;
    const w = mounted.get(id);
    const esc = e.code === 'Escape';
    if (!esc && e.target?.closest?.('input, textarea, select, [contenteditable]')) return;
    const action = w.def.keys?.[e.code] ?? (esc ? 'close' : null);
    if (!action) return;
    e.preventDefault?.();
    e.stopImmediatePropagation?.();
    e.stopPropagation?.();
    fire(id, action);
  };
  keyTarget?.addEventListener?.('keydown', onKey, true);

  return {
    mount,
    unmount,
    open,
    close,
    isOpen: (id) => Boolean(mounted.get(id)?.open),
    top: () => stack[stack.length - 1] ?? null,
    pausing: () => stack.some((id) => mounted.get(id)?.def.pausesGame),
    update,
    /**
     * Menu pad edges (`input.pollMenu()`) while a modal is on top: B closes, A clicks the
     * focused button, the d-pad or stick moves focus, LB/RB switch tabs.
     */
    pad(edges) {
      const id = stack[stack.length - 1];
      if (!id || !edges) return;
      const w = mounted.get(id);
      if (edges.back) return fire(id, 'close');
      if (edges.prevTab || edges.nextTab) cycleTab(w, edges.nextTab ? 1 : -1);
      for (const dir of Object.keys(DIRS)) if (edges[dir]) moveFocus(w, dir);
      if (edges.confirm) {
        const focused = doc.activeElement;
        if (focused?.tagName === 'BUTTON' && w.el.contains?.(focused)) focused.click();
      }
    },
    onAction(fn) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    dispose() {
      if (disposed) return;
      for (const id of [...stack].reverse()) close(id);
      disposed = true;
      keyTarget?.removeEventListener?.('keydown', onKey, true);
      for (const id of [...mounted.keys()]) unmount(id);
      listeners.clear();
    },
  };
};
