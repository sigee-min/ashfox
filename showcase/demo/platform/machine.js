/**
 * Generic finite state machines for the viewer simulation platform: `createMachine`
 * drives agents, the game director and the camera director; `createLifecycle` is the
 * strict session lifecycle of a game.
 */

const HISTORY_LIMIT = 8;

const wrapError = (err, id, state, hook) => {
  const message = err instanceof Error ? err.message : String(err);
  const wrapped = new Error(`Machine ${id} state ${state} ${hook} failed: ${message}`);
  wrapped.cause = err;
  return wrapped;
};

/**
 * def = { id?, initial, states: { name: { enter?, update?, exit?, on?: { event: target | fn } } } }
 * Hooks: enter(ctx, m, payload), update(ctx, dt, m), exit(ctx, m).
 * Event handlers: a target state name, or (ctx, payload, m) => target | true | null, where
 * `true` marks the event handled without a transition. `def.on` is a fallback table used
 * when the current state does not handle an event.
 */
export const createMachine = (def, ctx) => {
  const id = def?.id || 'machine';
  const states = def?.states || {};
  const queue = [];
  let transitioning = false;
  let elapsed = 0;

  const m = {
    id,
    state: null,
    prev: null,
    time: 0,
    history: [],
    go: (name, payload) => go(name, payload),
    send: (event, payload) => send(event, payload),
    update: (dt) => update(dt),
    is: (...names) => names.includes(m.state),
  };

  const assertState = (name) => {
    if (!Object.hasOwn(states, name)) throw new Error(`Unknown state ${name} in machine ${id}`);
  };

  const runHook = (state, hook, run) => {
    try {
      run();
      return null;
    } catch (err) {
      return wrapError(err, id, state, hook);
    }
  };

  const transition = (name, payload) => {
    const from = m.state;
    const exit = from != null ? states[from]?.exit : null;
    const exitErr = exit ? runHook(from, 'exit', () => exit(ctx, m)) : null;
    m.prev = from;
    m.state = name;
    m.time = 0;
    m.history.push({ from, to: name, at: elapsed });
    if (m.history.length > HISTORY_LIMIT) m.history.shift();
    const enter = states[name].enter;
    const enterErr = enter ? runHook(name, 'enter', () => enter(ctx, m, payload)) : null;
    return exitErr || enterErr;
  };

  const go = (name, payload) => {
    assertState(name);
    if (transitioning) {
      queue.push([name, payload]);
      return;
    }
    transitioning = true;
    let error = null;
    try {
      error = transition(name, payload);
      while (!error && queue.length) {
        const [next, nextPayload] = queue.shift();
        error = transition(next, nextPayload);
      }
    } finally {
      queue.length = 0;
      transitioning = false;
    }
    if (error) throw error;
  };

  const resolve = (handler, payload) => {
    if (typeof handler === 'function') {
      let result;
      try {
        result = handler(ctx, payload, m);
      } catch (err) {
        throw wrapError(err, id, m.state, 'event');
      }
      return result;
    }
    return handler;
  };

  const send = (event, payload) => {
    const local = states[m.state]?.on;
    const handler = local && Object.hasOwn(local, event) ? local[event] : def?.on?.[event];
    if (handler == null) return false;
    const target = resolve(handler, payload);
    if (target === true) return true;
    if (typeof target !== 'string' || !target) return false;
    go(target, payload);
    return true;
  };

  const update = (dt) => {
    if (m.state == null) return;
    m.time += dt;
    elapsed += dt;
    const hook = states[m.state]?.update;
    if (!hook) return;
    const state = m.state;
    const err = runHook(state, 'update', () => hook(ctx, dt, m));
    if (err) throw err;
  };

  if (def?.initial != null) go(def.initial);
  return m;
};

const LIFECYCLE_EDGES = {
  idle: ['loading'],
  loading: ['ready'],
  ready: ['running'],
  running: ['paused', 'ended'],
  paused: ['running', 'ended'],
  ended: ['running'],
  disposed: [],
};

/** Strict session lifecycle: idle → loading → ready → running ⇄ paused → ended; any → disposed. */
export const createLifecycle = (onChange) => {
  const life = {
    state: 'idle',
    can: (next) => {
      if (next === 'disposed') return life.state !== 'disposed';
      return (LIFECYCLE_EDGES[life.state] || []).includes(next);
    },
    to: (next) => {
      if (!life.can(next)) {
        throw new Error(`Invalid lifecycle transition ${life.state} -> ${next}`);
      }
      const prev = life.state;
      life.state = next;
      onChange?.(next, prev);
      return life;
    },
  };
  return life;
};
