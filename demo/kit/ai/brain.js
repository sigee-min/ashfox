import { createMachine } from '../../platform/machine.js';
import { allowBrainKeys } from '../ecs/unitSchema.js';
import { bossBrain } from './boss.js';
import { casterBrain } from './caster.js';
import { guardBrain } from './guard.js';
import { meleeBrain } from './melee.js';
import { rangedBrain } from './ranged.js';
import { sapperBrain } from './sapper.js';
import { supportBrain } from './support.js';
import { createTokens } from './target.js';
import { scoped } from '../util/scope.js';

/**
 * Kit module `ai` (contract §6.3): the brain registry, the `brain` component and the brain
 * system. A brain factory `(cfg, K) → machineDef` returns a platform machine definition
 * whose ctx is the entity (siege verbatim); kit extensions on the def are `busy` (states
 * that are not interruptible by orders), `hurt(e, amount, info, m)`, `death(e, info)` and
 * `attach(e)`. `e.brain = { id, cfg, def, at, think, drop }`; `think(e, dt)` runs before
 * the machine on every think (the boss phase driver).
 *
 * The system runs at `brain` 20.5 with `every: K.lod.rate(e)` (1/4/12 steps) and the
 * `perf.brainsPerStep` budget; each think gets the scaled time since that entity's last
 * think. With `sim.flowOrder: 'legacy'` (siege) one system at order 20 updates every unit
 * in id order, the hero through `K.hero.step`, at the full rate (siege `actorSystem`).
 */

const BRAINS = new Map();

/** Registers a brain id: `factory(cfg, K) → machineDef`. */
export const registerBrain = (id, value) => {
  BRAINS.set(id, value);
  return value;
};

/** Registered brain ids (built-ins and plugins). */
export const brainIds = () => [...BRAINS.keys()];

/** Registers a brain for one kit instance; the returned off restores the previous entry. */
export const scopeBrain = (id, value) => scoped(BRAINS, id, () => registerBrain(id, value));

registerBrain('melee', meleeBrain);
registerBrain('guard', guardBrain);
registerBrain('caster', casterBrain);
registerBrain('ranged', rangedBrain);
registerBrain('support', supportBrain);
registerBrain('sapper', sapperBrain);
registerBrain('boss', bossBrain);

// Built-in cfg keys beyond the §6.3 table (siege tune numbers and kit options).
allowBrainKeys(
  'attack',
  'jitter',
  'barrier',
  'goal',
  'raid',
  'hackDamage',
  'hackRate',
  'release',
  'muzzle',
  'exit',
  'gate',
  'bombs',
  'sfx',
  'engageRetarget',
  'damageScale',
  'swingRate',
  'castRate',
  'aimY',
  'aimSec',
  'spreadDeg',
  'specials',
  'retaliate',
  'follow',
  'stopAt',
  'windupRate',
  'phases',
);

const cfgOf = (raw = {}) => {
  const { id, ...cfg } = raw;
  return cfg;
};

export const createAi = (K) => {
  const tokens = createTokens();
  const defs = new Map();
  let clock = 0;

  /** Builds the machine def of brain `id` (cached per archetype when `e` has no override). */
  const build = (id, cfg = {}, e = null) => {
    const factory = BRAINS.get(id);
    if (!factory) throw new Error(`ai: unknown brain ${id}`);
    return factory(cfg, K);
  };

  const defFor = (e, raw) => {
    const arch = e.unit?.arch;
    const own = e.unit?.spec?.brain === raw;
    if (!own || !arch) return build(raw.id, cfgOf(raw), e);
    if (!defs.has(arch)) defs.set(arch, build(raw.id, cfgOf(raw), e));
    return defs.get(arch);
  };

  /**
   * Tears down the current machine def of `e` (a replaced brain or a boss phase): runs the
   * current state's `exit`, the def's `detach(e)` hook (support: its aura) and frees the
   * attack token.
   */
  const detach = (e) => {
    const m = e.machine;
    const def = e.brain?.def;
    if (m?.state != null) def?.states?.[m.state]?.exit?.(e, m);
    def?.detach?.(e);
    tokens.free(e);
  };

  /** Gives `e` a brain: `e.brain`, the machine (ctx = entity) and the hurt/death hooks. */
  const attach = (e, raw) => {
    if (!raw?.id) throw new Error('ai.attach needs a brain config with an id');
    if (e.brain) {
      detach(e);
      e.brain.drop?.(e);
    }
    e.K = K;
    const def = defFor(e, raw);
    const brain = { id: raw.id, cfg: raw, def, at: clock, think: null, drop: null };
    e.brain = brain;
    if (e.cooldown === undefined) e.cooldown = 0;
    e.machine = createMachine(def, e);
    def.attach?.(e);
    e.onHurt = (amount, info) => e.brain?.def.hurt?.(e, amount, info, e.machine);
    e.onDeath = (info) => e.brain?.def.death?.(e, info);
    return brain;
  };

  /** Moves the entity's goal (melee/ranged advance there, guards hold it); null clears. */
  const order = (e, goal) => {
    e.order = goal ? { x: goal.x, z: goal.z, yaw: goal.yaw } : null;
    if (e.order?.yaw === undefined && e.order) delete e.order.yaw;
    K.emit('ai:order', { e, goal: e.order });
    return e.order;
  };

  /** Not busy: alive and outside the def's `busy` states (orders may interrupt it). */
  const free = (e) =>
    Boolean(e?.alive && !e.dead && e.machine && !e.machine.is(...(e.brain?.def.busy || [])));

  /** Forces `target` and, when the brain is free and has an `engage` state, engages. */
  const focus = (e, target) => {
    e.target = target ?? null;
    const states = e.brain?.def.states;
    if (target && free(e) && states && Object.hasOwn(states, 'engage')) e.machine.go('engage');
    return e.target;
  };

  /** Makes the brain re-pick its target on its next think. */
  const retarget = (e) => {
    e.retarget = 0;
  };

  const drop = (e) => {
    tokens.free(e);
    e.brain?.def?.detach?.(e);
    e.brain?.drop?.(e);
  };

  /** One think: cooldown, abilities clock, the phase driver, the machine. */
  const think = (e, dt) => {
    e.cooldown = Math.max(0, (e.cooldown ?? 0) - dt);
    K.abilities?.tick?.(e, dt);
    e.brain.think?.(e, dt);
    if (!e.dead) e.machine.update(dt);
  };

  return {
    attach,
    detach,
    build,
    order,
    focus,
    retarget,
    free,
    tokens,
    drop,
    think,
    ids: brainIds,
    get clock() {
      return clock;
    },
    /** Advances the brain clock by one step's scaled dt (the system does this). */
    advance(dt) {
      clock += dt;
      return clock;
    },
  };
};

const legacyStep = (K, api) => (k) => {
  const dt = K.dt;
  api.advance(dt);
  const prev = !K.body;
  for (const e of K.store.with('unit')) {
    if (prev) e.prev?.copy?.(e.position);
    if (e.isPlayer && K.hero?.step) {
      e.cooldown = Math.max(0, (e.cooldown ?? 0) - dt);
      K.hero.step(e, dt);
      continue;
    }
    if (!e.brain) continue;
    e.brain.at = api.clock;
    api.think(e, dt);
  }
};

const kitStep = (K, api) => (k, list) => {
  const now = api.advance(K.dt);
  const frame = k.game.frame;
  if (!K.body) for (const e of k.store.with('brain')) e.prev?.copy?.(e.position);
  for (const e of list) {
    if (e.dead || !e.brain) continue;
    const dt = now - e.brain.at;
    e.brain.at = now;
    e.brain.seen = frame;
    if (dt > 0) api.think(e, dt);
  }
  // Brains that skip this step (LOD rate, budget) keep walking on their last wish.
  if (!K.body?.drive) return;
  for (const e of k.store.with('brain')) {
    const w = e.brain.wish;
    if (e.brain.seen !== frame && w && (w.x !== 0 || w.z !== 0)) K.body.drive(e, w.x, w.z);
  }
};

/** Kit module `ai`. */
export default {
  id: 'ai',
  needs: ['units', 'portals'],
  install(K) {
    const api = createAi(K);
    K.arch.component('brain', (k, e, spec) => api.attach(e, spec.brain));
    const offs = [
      K.on('unit:death', ({ e }) => api.drop(e)),
      K.on('unit:despawn', ({ e }) => api.drop(e)),
    ];
    if (K.spec?.sim?.flowOrder === 'legacy') {
      offs.push(K.systems.add({ id: 'ai', phase: 'brain', order: 20, run: legacyStep(K, api) }));
    } else {
      const budget = K.spec?.perf?.brainsPerStep;
      offs.push(
        K.systems.add({
          id: 'ai',
          phase: 'brain',
          order: 20.5,
          needs: ['brain'],
          every: (e) => K.lod?.rate?.(e) ?? 1,
          budget: Number.isFinite(budget) ? budget : undefined,
          run: kitStep(K, api),
        }),
      );
    }
    api.offs = offs;
    return api;
  },
  dispose(K) {
    for (const off of K.ai?.offs || []) off?.();
  },
};
