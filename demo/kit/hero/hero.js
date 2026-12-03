import { createMachine } from '../../platform/machine.js';
import { any, num, obj, opt, str } from '../schema.js';
import { cueOf } from '../util/hooks.js';
import { clamp, offFacingDeg } from '../util/math.js';
import { aimPoint, createLatch } from './aim.js';
import { HERO_DEF } from './moves.js';

/**
 * Kit module `hero` (contract §6.3): the player character. `spawn(arch, at)` spawns the
 * archetype, adds the `player` component (stamina, combo, i-frames, the attack cue) and
 * sets the follow camera target; the FSM is siege `player.js` verbatim (`hero/moves.js`)
 * with `T.hero` numbers (defaults = siege `TUNE.player`). Input: `edge(action)` is the
 * per-frame latch (cleared at the `latch` phase), `held(action)`, `aim()` the camera aim
 * point. Bindings (`spec.hero.bind`): `attack: 'ability:<id>'` takes the attack numbers
 * from that ability; other actions bound to `'ability:<id>'` call `K.abilities.use` on
 * their edge (from locomotion and attack, siege parity), `'ui:<x>'` pushes that intent.
 * Emits `hero:dead {p}` (and `hero:dodge {p}`).
 */

export const HERO = Object.freeze({
  walk: 4.2,
  sprint: 7,
  accel: 30,
  decel: 24,
  turn: 16,
  stamina: 100,
  sprintDrain: 12,
  staminaRegen: 20,
  staminaDelay: 0.8,
  hpRegen: 3,
  regenAfter: 5,
  killHeal: 8,
  dodge: {
    cost: 25,
    speed: 5.5,
    time: 0.55,
    iframes: 0.35,
    cancelAttack: 0.15,
    role: 'dodge',
    len: 0.84,
    sfx: 'sword_slash',
  },
  attack: {
    role: 'attack.heavy',
    rate: 1.35,
    damage: 28,
    arcDeg: 110,
    reach: 2.0,
    from: 0.48,
    lockRange: 3.5,
    lockCone: 70,
    buffer: 0.2,
    moveScale: 0.3,
    knock: 3.4,
    comboBonus: 1.35,
    kind: 'melee',
    sfx: 'sword_slash',
  },
  hit: { light: 0.32, heavy: 0.5, heavyAt: 20, behindDeg: 100, knock: 4 },
  ability: { aimMax: 22, aimFallback: 9 },
  hitstop: { time: 0.06, scale: 0.05 },
});

const NUMS = (keys) => Object.fromEntries(keys.map((k) => [k, opt(num())]));

/** `T.hero` schema: every key optional (defaults above); unknown keys are rejected. */
export const HERO_SCHEMA = obj({
  ...NUMS([
    'walk',
    'sprint',
    'accel',
    'decel',
    'turn',
    'stamina',
    'sprintDrain',
    'staminaRegen',
    'staminaDelay',
    'hpRegen',
    'regenAfter',
    'killHeal',
    'gravity',
  ]),
  dodge: opt(
    obj({
      ...NUMS(['cost', 'speed', 'time', 'iframes', 'cancelAttack', 'len']),
      role: opt(str()),
      sfx: opt(any()),
    }),
  ),
  attack: opt(
    obj({
      ...NUMS([
        'rate',
        'damage',
        'arcDeg',
        'reach',
        'from',
        'lockRange',
        'lockCone',
        'buffer',
        'moveScale',
        'knock',
        'comboBonus',
      ]),
      role: opt(str()),
      kind: opt(str()),
      sfx: opt(any()),
    }),
  ),
  hit: opt(obj(NUMS(['light', 'heavy', 'heavyAt', 'behindDeg', 'knock']))),
  ability: opt(obj(NUMS(['aimMax', 'aimFallback']))),
  hitstop: opt(obj(NUMS(['time', 'scale']))),
});

/** `HERO` deep-merged with a `T.hero` table (one level of nesting). */
export const heroConfig = (t = {}) => {
  const out = { ...HERO };
  for (const [k, v] of Object.entries(t || {})) {
    out[k] = v && typeof v === 'object' && !Array.isArray(v) ? { ...(HERO[k] || {}), ...v } : v;
  }
  return out;
};

const abilityOf = (bind) =>
  typeof bind === 'string' && bind.startsWith('ability:') ? bind.slice(8) : null;

/** Attack numbers: `hero.attack`, overridden by the ability bound to `attack`. */
export const attackConfig = (K, H) => {
  const id = abilityOf(K.spec?.hero?.bind?.attack);
  const ab = id ? K.T.abilities?.[id] : null;
  const AT = { ...H.attack, id: id ?? null };
  if (!ab) return AT;
  const cue = ab.cue || {};
  if (ab.role) AT.role = ab.role;
  if (ab.rate !== undefined) AT.rate = ab.rate;
  if (ab.damage !== undefined) AT.damage = ab.damage;
  if (ab.knock !== undefined) AT.knock = ab.knock;
  if (ab.kind) AT.kind = ab.kind;
  if (cue.arcDeg !== undefined) AT.arcDeg = cue.arcDeg;
  if (cue.reach !== undefined) AT.reach = cue.reach;
  if (cue.from !== undefined) AT.from = cue.from;
  const snd = ab.fx?.cast?.sound ?? ab.fx?.cast?.sfx;
  if (snd) AT.sfx = snd;
  return AT;
};

export const createHero = (K, table) => {
  const H = heroConfig(table);
  const latch = createLatch(K);
  const binds = Object.entries(K.spec?.hero?.bind || {}).filter(
    ([action]) => action !== 'attack' && action !== 'dodge',
  );
  let player = null;

  const attackCue = (p, AT) => {
    const fb = { from: AT.from, damage: AT.damage, arcDeg: AT.arcDeg, reach: 2 };
    if (K.combat?.strikeCue) return K.combat.strikeCue(p, { role: AT.role, cue: fb });
    const clip = K.anim?.clip?.(p, AT.role) ?? AT.role;
    const c = cueOf(p.hooks, clip, fb);
    c.to = (p.hooks?.cues || []).find((x) => x?.clip === clip)?.to ?? c.from + 0.16;
    return c;
  };

  /** Fires the ability / ui bindings whose action edged this frame. */
  const useBinds = (p) => {
    for (const [action, target] of binds) {
      const id = abilityOf(target);
      if (id) {
        if (latch.edge(action)) K.abilities?.use?.(p, id, {});
      } else if (typeof target === 'string' && target.startsWith('ui:')) {
        if (latch.edge(action)) K.intent(target, { by: p });
      }
    }
  };

  const onHurt = (p) => (amount, info) => {
    const HT = H.hit;
    p.hurtAt = K.game.time;
    K.svc.hud.damageFlash?.(clamp(amount / 40, 0.2, 1));
    K.svc.follow?.shake?.(clamp(amount / 50, 0.15, 0.5));
    // Heavy blows and hits from behind interrupt; light frontal hits only flinch an attack.
    const src = info.from?.position ?? info.blastAt ?? null;
    const behind =
      Boolean(src) &&
      offFacingDeg(p.yaw, src.x - p.position.x, src.z - p.position.z) > HT.behindDeg;
    const light = amount < HT.heavyAt && !behind;
    if (p.machine.is('attack') && light && p.clip.t > p.cue.from) return;
    p.machine.go('hit', { amount, kind: info.kind });
  };

  const onDeath = (p) => () => {
    p.hurtAt = K.game.time;
    K.svc.hud.damageFlash?.(1);
    K.svc.follow?.shake?.(0.6);
    K.emit('hero:dead', { p });
    K.flow?.send?.('playerDead', p);
  };

  /** Spawns the hero archetype at `at` and makes it the player. */
  const spawn = (arch, at) => {
    const p = K.units.spawn(arch, at);
    const AT = attackConfig(K, H);
    p.isPlayer = true;
    Object.assign(p, {
      K,
      heroCfg: H,
      atkCfg: AT,
      stamina: H.stamina,
      maxStamina: H.stamina,
      staminaAt: -10,
      hurtAt: -10,
      move: { x: 0, z: 0 },
      velocity: p.velocity ?? { x: 0, z: 0 },
      knock: p.knock ?? { x: 0, z: 0 },
      iframes: 0,
      combo: 0,
      comboAt: -10,
      queued: false,
      lock: null,
    });
    p.knockScale ??= 1;
    if (p.cooldown === undefined) p.cooldown = 0;
    p.cue = attackCue(p, AT);
    p.invulnerable = () => p.iframes > 0 && p.machine.is('dodge');
    p.onHurt = onHurt(p);
    p.onDeath = onDeath(p);
    K.store.add(p, 'player', { arch });
    p.machine = createMachine(HERO_DEF, p);
    player = p;
    K.svc.follow?.setTarget?.(p);
    K.emit('hero:spawn', { p });
    return p;
  };

  /** One FSM step of the hero (the system calls it; legacy mode: the ai system). */
  const step = (p, dt) => {
    if (!p?.machine || p.dead) return;
    p.machine.update(dt);
  };

  return {
    spawn,
    step,
    useBinds,
    edge: latch.edge,
    held: latch.held,
    press: latch.press,
    clear: latch.clear,
    aim: () => (player ? aimPoint(K, player, H.ability.aimFallback) : null),
    config: H,
    get player() {
      return player;
    },
  };
};

/** Kit module `hero`. */
export default {
  id: 'hero',
  needs: ['units'],
  tables: ['hero'],
  schema: { hero: HERO_SCHEMA },
  install(K, table) {
    const api = createHero(K, table);
    const offs = [];
    const legacy = K.spec?.sim?.flowOrder === 'legacy' && K.ai;
    if (!legacy) {
      offs.push(
        K.systems.add({
          id: 'hero',
          phase: 'brain',
          order: 20,
          needs: ['player'],
          run: (k, list) => {
            for (const p of list) {
              p.cooldown = Math.max(0, (p.cooldown ?? 0) - k.dt);
              api.step(p, k.dt);
            }
          },
        }),
      );
    }
    offs.push(K.systems.add({ id: 'hero_latch', phase: 'latch', frame: () => api.clear() }));
    offs.push(
      K.on('unit:death', ({ from }) => {
        const n = api.config.killHeal;
        if (from?.isPlayer && !from.dead && n > 0) from.hp = Math.min(from.maxHp, from.hp + n);
      }),
    );
    api.offs = offs;
    return api;
  },
  dispose(K) {
    for (const off of K.hero?.offs || []) off?.();
  },
};
