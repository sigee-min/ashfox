import { createMachine } from '../../platform/machine.js';
import { any, int, list, map, num, obj, oneOf, opt, ref, str } from '../schema.js';
import { fmt } from '../util/text.js';
import { pickKey, runActions } from './verbs.js';

export { registerAction, runActions, actionCtx, pickKey } from './verbs.js';

/**
 * Flow (contract §6.4, §7.7): a phase-table machine on `platform/machine.js`. The implicit
 * `start_menu` state idles until `handle.start()`, then the first update enters `first`
 * (default: the first phase key) with `n = startN` (default 1). A phase ends after
 * `duration` seconds or when `until` holds (`'intent:<kind>'`, `'waves.cleared'`,
 * `'event:<name>'`, `'rule:<name>'`), then goes to `next` (`'phase'`, `'phase+1'` bumps n,
 * `{ ifLast, else }` picks on `n >= total`). `victory` and `defeat` are terminal: entering
 * one runs its optional table actions, emits `flow:end` and ends the game after the
 * `end.victoryDelay` / `end.defeatDelay`. Lose then win rules are evaluated each step and on
 * rule events (see rules.js). Emits `flow:phase {from, to, n}` and `flow:end {result,
 * reason}`. Intents: `intent:<kind>` untils (e.g. `bell`) and `debug:phase {phase, n}` (only
 * with `spec.test.debug`).
 */

export const TERMINAL = Object.freeze(['victory', 'defeat']);

const ACTION = list(any());
const CHOICE = oneOf([str(), map(str())]);

const PHASE = obj({
  duration: opt(num(undefined, { min: 0 })),
  until: opt(str()),
  tod: opt(oneOf([num(), list(num())])),
  music: opt(any()),
  enter: opt(list(ACTION)),
  exit: opt(list(ACTION)),
  objective: opt(CHOICE),
  ui: opt(list(str())),
  timeScale: opt(num(undefined, { min: 0 })),
  next: opt(oneOf([str(), obj({ ifLast: str(), else: str() })])),
});

const RULE_ENTRY = obj({ rule: str(), reason: opt(str()) }, { open: true });

export const FLOW_SCHEMA = obj({
  initial: str('start_menu'),
  first: opt(str()),
  startN: int(1),
  total: int(1, { min: 0 }),
  phases: map(PHASE, () => ({})),
  lose: opt(list(RULE_ENTRY)),
  win: opt(list(RULE_ENTRY)),
  end: opt(obj({ victoryDelay: num(2.5, { min: 0 }), defeatDelay: num(3, { min: 0 }) })),
  extra: opt(any()),
});

const parseNext = (next, n, total) => {
  let target = next;
  if (target && typeof target === 'object') target = n >= total ? target.ifLast : target.else;
  if (typeof target !== 'string' || !target) return null;
  const m = /^(.+)\+1$/.exec(target);
  return m ? { phase: m[1], n: n + 1 } : { phase: target, n };
};

export const createFlow = (K, cfg = {}) => {
  const T = cfg || {};
  const phases = T.phases || {};
  const initial = T.initial ?? 'start_menu';
  const first = T.first ?? Object.keys(phases).find((id) => id !== initial) ?? null;
  const total = T.total ?? 0;
  let n = T.startN ?? 1;
  let started = false;
  let ended = null;
  let hit = false;
  let exitN = n;

  const reasonFor = (result) => {
    const list = result === 'victory' ? T.win : T.lose;
    const e = (list || []).find((r) => r.rule === 'phase' && r.is === result);
    return e?.reason ?? null;
  };

  const ctx = (phase, reason = null) => ({ n, total, last: n >= total, phase, reason });

  const finish = (result, reason) => {
    const stats = K.book?.stats;
    if (stats && Object.hasOwn(stats, 'time')) stats.time = K.game.time;
    K.game.end({
      result,
      reason,
      winner: null,
      wave: n,
      n,
      stats: K.book?.summary?.() ?? null,
    });
  };

  const states = {};
  let machine = null;

  const enter = (id) => {
    const def = phases[id] || {};
    hit = false;
    const reason = TERMINAL.includes(id) ? (ended?.reason ?? null) : null;
    if (def.timeScale !== undefined) K.feel?.push?.('phase', def.timeScale);
    runActions(K, def.enter, ctx(id, reason));
    K.emit('flow:phase', { from: machine?.prev ?? null, to: id, n });
  };

  const exit = (id) => {
    const def = phases[id] || {};
    if (def.timeScale !== undefined) K.feel?.pop?.('phase');
    runActions(K, def.exit, { ...ctx(id), n: exitN, last: exitN >= total });
  };

  const end = (result, reason = null) => {
    if (ended || !TERMINAL.includes(result)) return false;
    ended = { result, reason: reason ?? null };
    exitN = n;
    machine.go(result);
    K.emit('flow:end', { result, reason: ended.reason });
    const delays = T.end || {};
    const wait = result === 'victory' ? (delays.victoryDelay ?? 2.5) : (delays.defeatDelay ?? 3);
    K.game.after(wait, () => finish(result, ended.reason));
    return true;
  };

  const go = (phase, nextN = n) => {
    if (ended) return false;
    if (TERMINAL.includes(phase)) return end(phase, reasonFor(phase));
    if (!Object.hasOwn(phases, phase)) throw new Error(`flow: unknown phase ${phase}`);
    exitN = n;
    n = nextN;
    started = true;
    machine.go(phase);
    return true;
  };

  const advance = () => {
    const def = phases[machine.state];
    const next = parseNext(def?.next, n, total);
    return next ? go(next.phase, next.n) : false;
  };

  const untilHolds = (def) => {
    const u = def.until;
    if (!u) return false;
    if (hit) return true;
    if (u === 'waves.cleared') return Boolean(K.waves?.cleared?.());
    if (u.startsWith('rule:')) return Boolean(K.rules?.test?.(u.slice(5)));
    return false;
  };

  const update = (id, m) => {
    const def = phases[id] || {};
    if (def.duration !== undefined && m.time >= def.duration) advance();
    else if (untilHolds(def)) advance();
  };

  states[initial] = {
    update: () => {
      if (started && first) go(first, n);
    },
  };
  for (const id of new Set([...Object.keys(phases), ...TERMINAL])) {
    if (id === initial) continue;
    states[id] = TERMINAL.includes(id)
      ? { enter: () => enter(id) }
      : { enter: () => enter(id), update: (k, dt, m) => update(id, m), exit: () => exit(id) };
  }
  machine = createMachine({ id: 'kit_flow', initial, states }, K);

  /** Marks the current phase's `until` as met when it is `kind` (e.g. 'intent:bell'). */
  const send = (kind) => {
    const u = phases[machine.state]?.until;
    if (!u || ended || (u !== kind && u !== `event:${kind}` && u !== `intent:${kind}`)) {
      return false;
    }
    hit = true;
    return true;
  };

  const evaluate = () => {
    if (!started || ended) return null;
    const r = K.rules?.evaluate?.() ?? null;
    if (r) end(r.result, r.reason ?? null);
    return r;
  };

  const objective = () => {
    const id = machine.state;
    const def = phases[id];
    const key = pickKey(def?.objective, ctx(id, ended?.reason ?? null));
    const text = key ? K.S?.[key] : null;
    if (text == null) return '';
    const left = api.left;
    return fmt(text, { s: Math.ceil(left), left, n, total });
  };

  const api = {
    get phase() {
      return machine.state;
    },
    get n() {
      return n;
    },
    total,
    get left() {
      const d = phases[machine.state]?.duration;
      return d === undefined ? 0 : Math.max(0, d - machine.time);
    },
    get time() {
      return machine.time;
    },
    get started() {
      return started;
    },
    get ended() {
      return ended;
    },
    get machine() {
      return machine;
    },
    def: (id = machine.state) => phases[id] ?? null,
    send,
    go,
    advance,
    end,
    evaluate,
    objective,
    init: () => api,
    start: () => {
      started = true;
      return true;
    },
    step: (dt) => {
      evaluate();
      if (!ended) machine.update(dt);
    },
  };
  return api;
};

/** Intent kinds named by `until: 'intent:<kind>'` in the phase table. */
const untilIntents = (phases) => {
  const out = new Set();
  for (const def of Object.values(phases || {})) {
    if (def.until?.startsWith('intent:')) out.add(def.until.slice(7));
  }
  return [...out];
};

/** Event names named by `until: 'event:<name>'`. */
const untilEvents = (phases) => {
  const out = new Set();
  for (const def of Object.values(phases || {})) {
    if (def.until?.startsWith('event:')) out.add(def.until.slice(6));
  }
  return [...out];
};

/** Kit module `flow`. */
export default {
  id: 'flow',
  needs: ['intents', 'book'],
  after: ['waves', 'econ', 'shop', 'progress', 'squads', 'feel', 'fx'],
  tables: ['flow'],
  schema: { flow: FLOW_SCHEMA },
  install(K, cfg) {
    const api = createFlow(K, cfg || {});
    const offs = [];
    for (const kind of untilIntents(cfg?.phases)) {
      K.intents.on(kind, () => (api.send(`intent:${kind}`) ? true : 'not now'));
    }
    for (const name of untilEvents(cfg?.phases)) {
      offs.push(K.on(name, () => api.send(`event:${name}`)));
    }
    K.intents.on('debug:phase', (k, p) => {
      if (!k.spec?.test?.debug) return 'debug off';
      if (!p?.phase) return 'no phase';
      api.start();
      return api.go(p.phase, Number.isFinite(p.n) ? p.n : api.n) ? true : 'ended';
    });
    K.systems.add({ id: 'flow', phase: 'flow', run: (k, list, dt) => api.step(dt) });
    api.offs = offs;
    return api;
  },
  dispose: (K) => K.flow?.offs?.forEach((off) => off()),
};
