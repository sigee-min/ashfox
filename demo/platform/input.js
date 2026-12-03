/**
 * Player input for the landing-viewer game platform: keyboard, mouse (pointer lock),
 * wheel zoom and the standard-mapping gamepad, folded into one intent `state`.
 *
 * Conventions:
 * - `state.move` is camera-relative intent: x = strafe right, y = forward (W). Length <= 1.
 * - `state.look` accumulates mouse-equivalent pixels since the last `consume()`
 *   (dx right, dy down). The right stick feeds the same delta in `poll(dt)`.
 * - `state.zoom` accumulates wheel deltaY (positive = zoom out) since the last consume.
 * - `pressed(action)` is edge-triggered and stays true until `consume()`.
 *
 * Key events whose target is an editable field or an interactive control (button, link,
 * anything inside `[data-hud-interactive]`) are ignored so HUD menus keep native keyboard
 * behaviour. Losing pointer lock while the game wanted it (the browser eats Esc) raises a
 * `pause` edge so the session can open its pause menu.
 */

export const ACTIONS = Object.freeze(['attack', 'dodge', 'ability', 'pause', 'sprint', 'confirm']);
const HELD = ['attack', 'dodge', 'ability', 'pause', 'sprint'];

const KEY_MOVE = {
  KeyW: [0, 1],
  ArrowUp: [0, 1],
  KeyS: [0, -1],
  ArrowDown: [0, -1],
  KeyA: [-1, 0],
  ArrowLeft: [-1, 0],
  KeyD: [1, 0],
  ArrowRight: [1, 0],
};
const KEY_ACTION = {
  ShiftLeft: 'sprint',
  ShiftRight: 'sprint',
  Space: 'dodge',
  KeyJ: 'attack',
  KeyF: 'ability',
  Escape: 'pause',
  KeyP: 'pause',
  Enter: 'confirm',
};
// Standard mapping: 0 A, 1 B, 2 X, 3 Y, 4 LB, 5 RB, 6 LT, 7 RT, 9 Start, 10 L3.
const PAD_ACTION = [
  [7, 'attack'],
  [2, 'attack'],
  [1, 'dodge'],
  [3, 'ability'],
  [4, 'sprint'],
  [10, 'sprint'],
  [9, 'pause'],
  [0, 'confirm'],
];
const STICK_DEAD = 0.18;
const STICK_LOOK = 900; // px per second at full deflection
const TRIGGER_ON = 0.35;

const clampLen = (x, y) => {
  const len = Math.hypot(x, y);
  return len > 1 ? [x / len, y / len] : [x, y];
};

const deadzone = (x, y) => {
  const len = Math.hypot(x, y);
  if (len < STICK_DEAD) return [0, 0];
  const k = Math.min(1, (len - STICK_DEAD) / (1 - STICK_DEAD)) / len;
  return [x * k, y * k];
};

const isEditable = (el) => {
  if (!el || el.nodeType !== 1) return false;
  const tag = el.tagName;
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true;
  return Boolean(el.isContentEditable);
};

const isInteractive = (el) => {
  if (!el || el.nodeType !== 1 || typeof el.closest !== 'function') return false;
  return Boolean(el.closest('button, a[href], [role="button"], [data-hud-interactive]'));
};

const nowMs = () => (typeof performance !== 'undefined' ? performance.now() : Date.now());

/**
 * Merges game `bindings` (`{ keys:{code:action}, pad:{index:action}, held:[action] }`) over
 * the default maps. Bound keys and pad buttons replace defaults on the same code/index.
 */
export const resolveBindings = (bindings = null) => {
  const keys = { ...KEY_ACTION };
  for (const [code, action] of Object.entries(bindings?.keys || {})) {
    if (typeof action === 'string' && action) keys[code] = action;
  }
  const bound = Object.entries(bindings?.pad || {})
    .map(([index, action]) => [Number(index), action])
    .filter(([index, action]) => Number.isInteger(index) && typeof action === 'string' && action);
  const taken = new Set(bound.map(([index]) => index));
  const pad = [...PAD_ACTION.filter(([index]) => !taken.has(index)), ...bound];
  const held = [...HELD];
  for (const action of bindings?.held || []) if (!held.includes(action)) held.push(action);
  const actions = [...ACTIONS];
  for (const action of [...Object.values(keys), ...pad.map(([, a]) => a), ...held]) {
    if (!actions.includes(action)) actions.push(action);
  }
  return { keys, pad, held, actions: Object.freeze(actions) };
};

const blankState = (held = []) => ({
  move: { x: 0, y: 0 },
  look: { dx: 0, dy: 0 },
  zoom: 0,
  sprint: false,
  attack: false,
  dodge: false,
  ability: false,
  pause: false,
  confirm: false,
  ...Object.fromEntries(held.map((action) => [action, false])),
  device: 'keyboard',
});

/** Shared edge/held bookkeeping used by both the live and the scripted input. */
const createCore = (held = []) => {
  const state = blankState(held);
  const edges = new Set();
  return {
    state,
    edges,
    pressed: (action) => edges.has(action),
    /** Resets per-frame look/zoom accumulators. */
    consumeLook() {
      state.look.dx = 0;
      state.look.dy = 0;
      state.zoom = 0;
    },
    /** Clears edges; call only once a fixed step has had the chance to read them. */
    consumeEdges() {
      edges.clear();
    },
    consume() {
      edges.clear();
      state.look.dx = 0;
      state.look.dy = 0;
      state.zoom = 0;
    },
    clearAll() {
      edges.clear();
      for (const key of Object.keys(state)) if (typeof state[key] === 'boolean') state[key] = false;
      Object.assign(state, blankState(held), { device: state.device });
    },
  };
};

export const createInput = ({
  host,
  target = host,
  enabled = true,
  lockTarget,
  bindings = null,
} = {}) => {
  const map = resolveBindings(bindings);
  const core = createCore(map.held);
  const { state, edges } = core;
  const doc = typeof document !== 'undefined' ? document : null;
  const win = typeof window !== 'undefined' ? window : null;
  const lockEl = lockTarget || target || host || null;
  const keys = new Set();
  const keyActions = new Map(); // action -> count of held sources
  const mouse = { attack: false, ability: false };
  const pad = { prev: [], move: [0, 0], held: new Set(), index: -1 };
  let active = Boolean(enabled);
  let wantLock = false;
  let disposed = false;
  let lockLostAt = -Infinity;

  const press = (action) => {
    edges.add(action);
  };

  const refreshKeys = () => {
    let x = 0;
    let y = 0;
    for (const code of keys) {
      const m = KEY_MOVE[code];
      if (m) {
        x += m[0];
        y += m[1];
      }
    }
    const kb = clampLen(Math.sign(x), Math.sign(y));
    const [mx, my] = clampLen(kb[0] + pad.move[0], kb[1] + pad.move[1]);
    state.move.x = mx;
    state.move.y = my;
    for (const action of map.held) {
      state[action] =
        (keyActions.get(action) || 0) > 0 || Boolean(mouse[action]) || pad.held.has(action);
    }
  };

  const reset = () => {
    keys.clear();
    keyActions.clear();
    mouse.attack = false;
    mouse.ability = false;
    pad.move = [0, 0];
    pad.held.clear();
    core.clearAll();
  };

  const skipKey = (e) => !active || disposed || isEditable(e.target) || isInteractive(e.target);

  const onKeyDown = (e) => {
    if (skipKey(e) || e.metaKey || e.ctrlKey || e.altKey) return;
    const code = e.code;
    const isMove = Boolean(KEY_MOVE[code]);
    const action = map.keys[code];
    if (!isMove && !action) return;
    e.preventDefault();
    state.device = 'keyboard';
    if (keys.has(code)) return;
    if (e.repeat) {
      // A held key whose state a reset (pause, blur, lock change) dropped: track it again
      // without raising an edge, so movement resumes without re-pressing.
      if (isMove || (action && action !== 'pause' && map.held.includes(action))) {
        keys.add(code);
        if (action) keyActions.set(action, (keyActions.get(action) || 0) + 1);
        refreshKeys();
      }
      return;
    }
    // Some browsers deliver the Esc that already broke pointer lock (and raised `pause`).
    if (code === 'Escape' && nowMs() - lockLostAt < 300) return;
    keys.add(code);
    if (action) {
      keyActions.set(action, (keyActions.get(action) || 0) + 1);
      press(action);
    }
    refreshKeys();
  };

  const onKeyUp = (e) => {
    const code = e.code;
    if (!keys.has(code)) return;
    keys.delete(code);
    const action = map.keys[code];
    if (action) keyActions.set(action, Math.max(0, (keyActions.get(action) || 0) - 1));
    refreshKeys();
  };

  const onMouseDown = (e) => {
    if (!active || disposed || isInteractive(e.target) || isEditable(e.target)) return;
    const action = e.button === 0 ? 'attack' : e.button === 2 ? 'ability' : null;
    if (!action) return;
    state.device = 'keyboard';
    if (isLocked()) e.preventDefault();
    mouse[action] = true;
    press(action);
    refreshKeys();
  };

  const onMouseUp = (e) => {
    const action = e.button === 0 ? 'attack' : e.button === 2 ? 'ability' : null;
    if (!action || !mouse[action]) return;
    mouse[action] = false;
    refreshKeys();
  };

  const onMouseMove = (e) => {
    if (!active || !isLocked()) return;
    // Guard against the occasional huge spike some browsers report on lock changes.
    const dx = Number(e.movementX) || 0;
    const dy = Number(e.movementY) || 0;
    if (Math.abs(dx) > 400 || Math.abs(dy) > 400) return;
    state.look.dx += dx;
    state.look.dy += dy;
  };

  const onWheel = (e) => {
    if (!active || isInteractive(e.target)) return;
    e.preventDefault();
    const scale = e.deltaMode === 1 ? 33 : e.deltaMode === 2 ? 400 : 1;
    state.zoom += e.deltaY * scale;
  };

  const onContextMenu = (e) => {
    if (active && !isInteractive(e.target)) e.preventDefault();
  };

  const onLockChange = () => {
    const locked = isLocked();
    if (!locked && wantLock && active) {
      wantLock = false;
      lockLostAt = nowMs();
      reset();
      press('pause');
    }
  };

  const onBlur = () => reset();
  const onVisibility = () => {
    if (doc?.visibilityState === 'hidden') reset();
  };

  const isLocked = () => Boolean(doc && lockEl && doc.pointerLockElement === lockEl);

  const lock = () => {
    if (!active || disposed || !lockEl?.requestPointerLock) return false;
    wantLock = true;
    if (isLocked()) return true;
    try {
      const res = lockEl.requestPointerLock({ unadjustedMovement: true });
      if (res && typeof res.catch === 'function') {
        res.catch(() => {
          try {
            const retry = lockEl.requestPointerLock();
            retry?.catch?.(() => {});
          } catch {
            /* lock is best-effort */
          }
        });
      }
    } catch {
      try {
        lockEl.requestPointerLock();
      } catch {
        /* lock is best-effort */
      }
    }
    return true;
  };

  const unlock = () => {
    wantLock = false;
    if (isLocked()) doc.exitPointerLock?.();
  };

  /** Reads the first connected standard gamepad. Call once per frame before the game reads. */
  const poll = (dt = 1 / 60) => {
    if (!active || disposed || typeof navigator === 'undefined' || !navigator.getGamepads) return;
    let gp = null;
    for (const candidate of navigator.getGamepads() || []) {
      if (candidate && candidate.connected) {
        gp = candidate;
        break;
      }
    }
    if (!gp) {
      if (pad.held.size || pad.move[0] || pad.move[1]) {
        pad.held.clear();
        pad.move = [0, 0];
        refreshKeys();
      }
      pad.prev = [];
      return;
    }
    const axes = gp.axes || [];
    pad.move = deadzone(axes[0] || 0, -(axes[1] || 0));
    const [rx, ry] = deadzone(axes[2] || 0, axes[3] || 0);
    const step = Math.min(0.1, Math.max(0, dt));
    state.look.dx += rx * Math.abs(rx) * STICK_LOOK * step;
    state.look.dy += ry * Math.abs(ry) * STICK_LOOK * step;
    const buttons = gp.buttons || [];
    const now = buttons.map((b) => Boolean(b && (b.pressed || b.value > TRIGGER_ON)));
    pad.held.clear();
    let any = Math.hypot(pad.move[0], pad.move[1]) > 0 || rx !== 0 || ry !== 0;
    for (const [index, action] of map.pad) {
      if (!now[index]) continue;
      any = true;
      pad.held.add(action);
      if (!pad.prev[index]) press(action);
    }
    if (now[12] && !pad.prev[12]) state.zoom -= 240;
    if (now[13] && !pad.prev[13]) state.zoom += 240;
    pad.prev = now;
    if (any) state.device = 'gamepad';
    refreshKeys();
  };

  /**
   * Menu buttons as edges while gameplay input is disabled, so a pad can drive the pause and
   * end menus and modal widgets: Start, A (confirm), B (back), LB/RB (`prevTab`/`nextTab`)
   * and `up/down/left/right` from the d-pad (12–15) or the left stick. Shares `pad.prev`,
   * so a held Start does not re-pause.
   */
  const pollMenu = () => {
    const out = {
      start: false,
      confirm: false,
      back: false,
      up: false,
      down: false,
      left: false,
      right: false,
      prevTab: false,
      nextTab: false,
    };
    if (active || disposed || typeof navigator === 'undefined' || !navigator.getGamepads) {
      return out;
    }
    let gp = null;
    for (const candidate of navigator.getGamepads() || []) {
      if (candidate && candidate.connected) {
        gp = candidate;
        break;
      }
    }
    if (!gp) {
      pad.prev = [];
      return out;
    }
    const now = (gp.buttons || []).map((b) => Boolean(b && (b.pressed || b.value > TRIGGER_ON)));
    const edge = (i) => Boolean(now[i] && !pad.prev[i]);
    out.start = edge(9);
    out.confirm = edge(0);
    out.back = edge(1);
    out.prevTab = edge(4);
    out.nextTab = edge(5);
    // Left stick as a 4-way with hysteresis: one edge per push past 0.6.
    const ax = Number(gp.axes?.[0]) || 0;
    const ay = Number(gp.axes?.[1]) || 0;
    const dir =
      Math.hypot(ax, ay) < 0.6
        ? null
        : Math.abs(ax) > Math.abs(ay)
          ? ax > 0
            ? 'right'
            : 'left'
          : ay > 0
            ? 'down'
            : 'up';
    const stick = dir && dir !== pad.menuStick ? dir : null;
    pad.menuStick = dir;
    out.up = edge(12) || stick === 'up';
    out.down = edge(13) || stick === 'down';
    out.left = edge(14) || stick === 'left';
    out.right = edge(15) || stick === 'right';
    pad.prev = now;
    if (Object.values(out).some(Boolean)) state.device = 'gamepad';
    return out;
  };

  const listen = (el, type, fn, opts) => {
    el?.addEventListener?.(type, fn, opts);
    return () => el?.removeEventListener?.(type, fn, opts);
  };
  const offs = [
    listen(win, 'keydown', onKeyDown),
    listen(win, 'keyup', onKeyUp),
    listen(win, 'blur', onBlur),
    listen(doc, 'visibilitychange', onVisibility),
    listen(doc, 'pointerlockchange', onLockChange),
    listen(target, 'mousedown', onMouseDown),
    listen(win, 'mouseup', onMouseUp),
    listen(doc, 'mousemove', onMouseMove),
    listen(target, 'wheel', onWheel, { passive: false }),
    listen(target, 'contextmenu', onContextMenu),
  ];

  return {
    state,
    actions: map.actions,
    pressed: core.pressed,
    consume: core.consume,
    consumeLook: core.consumeLook,
    consumeEdges: core.consumeEdges,
    takeIntents: () => [],
    poll,
    pollMenu,
    lock,
    unlock,
    isLocked,
    get enabled() {
      return active;
    },
    setEnabled(on) {
      active = Boolean(on) && !disposed;
      if (!active) {
        unlock();
        reset();
      }
    },
    reset,
    dispose() {
      if (disposed) return;
      unlock();
      reset();
      disposed = true;
      active = false;
      for (const off of offs) off();
    },
  };
};

/**
 * Deterministic input with the same API, for headless tests and bots.
 * `frames` is an array of partial states (one per `poll()`; the last one's held state repeats) or a
 * function `(index, input) => partial`. A partial may carry `move`, `look`, `zoom`, any
 * held action as a boolean (any action name, bound or not), `press: ['attack', ...]` for
 * explicit edges and `intents: [{kind, payload}]` (one-shot, collected by `takeIntents()`).
 * Held actions that flip false -> true also raise an edge. `set(partial)` drives it directly.
 */
const NOT_ACTIONS = new Set(['move', 'look', 'zoom', 'press', 'intents', 'device']);

export const createScriptedInput = (frames = []) => {
  const core = createCore();
  const { state, edges } = core;
  const actions = [...ACTIONS];
  const queued = [];
  let index = 0;
  let locked = false;
  let active = true;

  const apply = (partial) => {
    if (!partial) return;
    if (partial.move) {
      const [x, y] = clampLen(Number(partial.move.x) || 0, Number(partial.move.y) || 0);
      state.move.x = x;
      state.move.y = y;
    }
    if (partial.look) {
      state.look.dx += Number(partial.look.dx) || 0;
      state.look.dy += Number(partial.look.dy) || 0;
    }
    if (partial.zoom) state.zoom += Number(partial.zoom) || 0;
    for (const [action, value] of Object.entries(partial)) {
      if (NOT_ACTIONS.has(action) || typeof value !== 'boolean') continue;
      if (!actions.includes(action)) actions.push(action);
      if (value && !state[action]) edges.add(action);
      state[action] = value;
    }
    for (const action of partial.press || []) {
      if (!actions.includes(action)) actions.push(action);
      edges.add(action);
    }
    for (const intent of partial.intents || []) {
      if (intent && typeof intent.kind === 'string') queued.push(intent);
    }
  };

  const frameAt = (i) => {
    if (typeof frames === 'function') return frames(i, api);
    if (!Array.isArray(frames) || frames.length === 0) return null;
    if (i < frames.length) return frames[i];
    // Past the end the last frame's held state repeats, but not its one-shot edges or intents.
    const { press, look, zoom, intents, ...held } = frames[frames.length - 1] || {};
    return held;
  };

  const api = {
    state,
    get actions() {
      return actions.slice();
    },
    /** Returns and clears the intents carried by the frames polled since the last call. */
    takeIntents: () => queued.splice(0, queued.length),
    pressed: core.pressed,
    consume: core.consume,
    consumeLook: core.consumeLook,
    consumeEdges: core.consumeEdges,
    pollMenu: () => ({ start: false, confirm: false, back: false }),
    poll() {
      if (!active) return;
      apply(frameAt(index));
      index += 1;
    },
    set: apply,
    get frame() {
      return index;
    },
    lock() {
      locked = active;
      return locked;
    },
    unlock() {
      locked = false;
    },
    isLocked: () => locked,
    get enabled() {
      return active;
    },
    setEnabled(on) {
      active = Boolean(on);
      if (!active) core.clearAll();
    },
    reset: core.clearAll,
    dispose() {
      active = false;
      locked = false;
      queued.length = 0;
      core.clearAll();
    },
  };
  return api;
};
