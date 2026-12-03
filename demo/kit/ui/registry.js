import { radialPick } from '../../platform/uikit.js';
import * as daybar from './daybar.js';
import * as board from './board.js';
import * as deploy from './deploy.js';
import * as radial from './radial.js';
import * as prompt from './prompt.js';
import * as bars from './bars.js';
import * as roster from './roster.js';
import * as summary from './summary.js';

/**
 * Kit ui bindings (contract §6.6, §8). For each id in `spec.ui` (and each
 * `plugins.widgets` factory) the module registers a view part (`view.widgets[id] =
 * model(K)`) and mounts `widget(K, cfg)` on `svc.widgets` (null widgets headless); the
 * `summary` id registers the `'summary'` HUD menu instead. Widget actions come back through
 * `handle.intent → intentOf(widget, action, payload)`, which maps them with the widget's
 * `actions` table to `[kind, payload]` intents. Modal widgets open only in flow phases whose
 * `ui` list names them and close when the phase changes. Intents: `ui:open {widget}`,
 * `ui:close {widget}` (the radial pushes / pops the `feel` scale `'radial'` 0.3).
 */

const WIDGETS = new Map();

/** Registers a widget id: `{ widget(K, cfg), model(K), actions?, menu? }`. */
export const registerWidget = (id, value) => {
  WIDGETS.set(id, value);
  return value;
};

for (const [id, mod] of Object.entries({
  daybar,
  board,
  deploy,
  radial,
  prompt,
  bars,
  roster,
  summary,
})) {
  registerWidget(id, mod);
}

export const widgetIds = () => [...WIDGETS.keys()];

const ORDER_KEYS = ['order1', 'order2', 'order3', 'order4', 'order5'];
const RADIAL_SCALE = 40;
/** The accumulated pick vector is clamped so a sector change never needs a long push back. */
const RADIAL_CAP = 2 * RADIAL_SCALE;
/** A focus order picks the nearest live foe within this many metres of the aim point. */
const FOCUS_RADIUS = 3;

export const createUi = (K, cfg = {}) => {
  const entries = new Map(); // id -> { def, actions, handle }
  const offs = [];
  const opened = new Set();
  const tabs = new Map();
  const R = { open: false, active: null, company: null, dx: 0, dy: 0, held: false, focus: null };
  const svc = K.svc;

  const allowedNow = (id) => {
    const list = K.flow?.def?.()?.ui;
    return Array.isArray(list) && list.includes(id);
  };

  const add = (id, src, def) => {
    const model = src.model ?? def?.model;
    if (typeof model === 'function') offs.push(K.view.part(id, (k) => model(k)));
    const entry = { id, def, actions: src.actions ?? def?.actions ?? {}, handle: null };
    if (def && typeof svc.widgets?.mount === 'function') {
      entry.handle = svc.widgets.mount(def);
      if (!def.modal) opened.add(id);
    }
    entries.set(id, entry);
  };

  const mountAll = () => {
    for (const id of K.spec?.ui ?? []) {
      const src = WIDGETS.get(id);
      if (!src) throw new Error(`ui: unknown widget ${id}`);
      if (src.menu) {
        const off = svc.hud?.registerMenu?.(id, src.menu(K));
        if (typeof off === 'function') offs.push(off);
      }
      add(id, src, src.widget?.(K, cfg[id] ?? {}) ?? null);
    }
    for (const [id, make] of Object.entries(K.spec?.plugins?.widgets ?? {})) {
      const def = make(K);
      add(id, def || {}, def);
    }
  };

  const open = (id) => {
    const e = entries.get(id);
    if (!e) return 'no widget';
    if (e.def?.modal && !allowedNow(id)) return 'not now';
    if (opened.has(id)) return true;
    opened.add(id);
    svc.widgets?.open?.(id, K.view.compose().widgets?.[id]);
    K.emit('ui:open', { widget: id });
    return true;
  };

  const close = (id) => {
    if (!opened.has(id) || !entries.get(id)?.def?.modal) return false;
    opened.delete(id);
    svc.widgets?.close?.(id);
    K.emit('ui:close', { widget: id });
    return true;
  };

  const radialOpen = (company) => {
    if (R.open || !entries.has('radial')) return R.open ? true : 'no radial';
    R.open = true;
    R.active = null;
    R.company = company ?? R.company;
    K.feel?.push?.('radial', 0.3);
    K.emit('ui:open', { widget: 'radial' });
    return true;
  };

  const radialClose = () => {
    if (!R.open) return false;
    R.open = false;
    K.feel?.pop?.('radial');
    K.emit('ui:close', { widget: 'radial' });
    return true;
  };

  const isHeld = (action) => {
    if (typeof K.hero?.held === 'function') return Boolean(K.hero.held(action));
    return Boolean(svc.input?.state?.[action]);
  };

  const pressedKey = () => {
    for (let i = 0; i < ORDER_KEYS.length; i += 1) {
      const a = ORDER_KEYS[i];
      if (isHeld(a) || K.hero?.edge?.(a)) return i + 1;
    }
    return 0;
  };

  /** The live foe of the player nearest the aim point (within FOCUS_RADIUS), or null. */
  const focusTarget = (aim) => {
    const pl = K.units?.player;
    const at = aim?.point ?? aim;
    if (!pl || !Number.isFinite(at?.x) || !Number.isFinite(at?.z) || !K.grid?.nearest) return null;
    const foe = (e) =>
      e !== pl &&
      Boolean(e.unit) &&
      e.alive !== false &&
      !e.dead &&
      (K.factions?.isFoe ? K.factions.isFoe(pl, e) : e.faction !== pl.faction);
    return K.grid.nearest(at, FOCUS_RADIUS, foe)?.e ?? null;
  };

  /** Radial sectors; `focus` is disabled while no foe stands near the aim point. */
  const sectorsNow = () =>
    radial.sectorsOf(K).map((s) => (s.id === 'focus' && !R.focus ? { ...s, disabled: true } : s));

  /** Frame-side radial driver: hold to open, look/keys to pick, release to order. */
  const frame = () => {
    if (!entries.has('radial')) return;
    const held = isHeld('command');
    if (held && !R.held) {
      R.dx = 0;
      R.dy = 0;
      R.active = null;
      K.intent('ui:open', { widget: 'radial' });
    }
    if (held) {
      // The pick consumes the look delta (this runs before the follow camera), so choosing a
      // sector neither turns the camera nor moves the aim point the order is sent to.
      const look = svc.input?.state?.look;
      if (look) {
        R.dx += Number(look.dx) || 0;
        R.dy += Number(look.dy) || 0;
        look.dx = 0;
        look.dy = 0;
      }
      const m = Math.hypot(R.dx, R.dy);
      if (m > RADIAL_CAP) {
        R.dx *= RADIAL_CAP / m;
        R.dy *= RADIAL_CAP / m;
      }
      R.focus = focusTarget(K.hero?.aim?.() ?? null);
      const key = pressedKey();
      // A key pick sticks: it resets the look vector, which then has to leave the dead zone
      // again before it overrides the pick.
      if (key) {
        R.dx = 0;
        R.dy = 0;
      }
      const pick = radialPick({
        sectors: sectorsNow(),
        dx: R.dx / RADIAL_SCALE,
        dy: R.dy / RADIAL_SCALE,
        key,
      });
      if (key || pick) R.active = pick;
    } else if (R.held) {
      if (R.active) {
        const aim = K.hero?.aim?.() ?? null;
        const target = R.active === 'focus' ? focusTarget(aim) : null;
        K.intent('order', {
          // No roster selection: the order goes to every company, wherever it is posted.
          company: R.company ?? 'all',
          kind: R.active,
          at: aim?.point ?? aim,
          target: target?.id ?? null,
        });
      }
      K.intent('ui:close', { widget: 'radial' });
    }
    R.held = held;
  };

  const intentOf = (widget, action, payload) => {
    if (action === 'tab' && payload?.id) {
      tabs.set(widget, payload.id);
      return null;
    }
    const map = entries.get(widget)?.actions ?? WIDGETS.get(widget)?.actions;
    const fn = map?.[action];
    if (typeof fn !== 'function') return null;
    const out = fn(payload ?? {}, K);
    return Array.isArray(out) ? out : null;
  };

  offs.push(
    K.on('flow:phase', () => {
      for (const id of [...opened]) if (entries.get(id)?.def?.modal && !allowedNow(id)) close(id);
    }),
  );

  return {
    open,
    close,
    intentOf,
    frame,
    mountAll,
    isOpen: (id) => (id === 'radial' ? R.open : opened.has(id)),
    tab: (id) => tabs.get(id) ?? null,
    /** Focused company for radial orders (`null` = every company). */
    select: (companyId) => {
      R.company = companyId ?? null;
      return true;
    },
    get radial() {
      return {
        open: R.open,
        active: R.active,
        company: R.company,
        disabled: R.focus ? [] : ['focus'],
      };
    },
    get mounted() {
      return [...entries.keys()];
    },
    openRadial: radialOpen,
    closeRadial: radialClose,
    dispose: () => {
      offs.forEach((off) => off?.());
      for (const e of entries.values()) e.handle?.dispose?.();
      entries.clear();
      if (R.open) radialClose();
    },
  };
};

/** Kit module `ui`. */
export default {
  id: 'ui',
  needs: ['view', 'intents'],
  after: ['flow', 'squads', 'shop', 'econ', 'progress', 'interact', 'props', 'hero', 'feel'],
  install(K) {
    const api = createUi(K, {});
    K.intents.on('ui:open', (k, p) => {
      const id = p?.widget;
      if (id === 'radial') return api.openRadial(p?.company);
      return id ? api.open(id) : 'no widget';
    });
    K.intents.on('ui:close', (k, p) => {
      const id = p?.widget;
      if (id === 'radial') return api.closeRadial() || 'not open';
      return api.close(id) || 'not open';
    });
    return api;
  },
  build: (K) => K.ui?.mountAll?.(),
  dispose: (K) => K.ui?.dispose?.(),
};
