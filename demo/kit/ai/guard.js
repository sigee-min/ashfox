import { flatDist } from '../util/math.js';
import { cueOf, metaNumber } from '../util/hooks.js';
import { attackOf, isFoeOf, reactOf } from './melee.js';
import {
  clipOf,
  crossed,
  done,
  idle,
  jittered,
  nearestFoe,
  play,
  start,
  tick,
  turnTo,
  walk,
} from './act.js';
import { barrierOf, crossGoal, homeOf, isOutside, outward } from './target.js';

/**
 * Brain `guard` (contract §6.3), the siege RANGER verbatim: hold a post (squad slot when
 * present, else the spawn post), engage foes inside the leash, cross the barrier through
 * the gate, cut with the archetype attack and flinch on heavy blows. Options: `block`
 * (raise a guard against a swinging foe in front: `resist` scaled by `1 - reduce`) and
 * `brace` (hold ground facing a `vsTag` foe until it is in reach).
 */

const DEF = {
  aggro: 10,
  leash: 9,
  retarget: 0.4,
  engageRetarget: 0.5,
  damageScale: 0.75,
  jitter: [0.8, 1.3],
  swingRate: 1.15,
};

const BLOCK_KINDS = ['melee', 'slash', 'pierce', 'blunt'];

export const guardBrain = (raw, K) => {
  const cfg = { ...DEF, ...raw };
  const B = barrierOf(K, cfg);
  const every = Array.isArray(cfg.retarget) ? cfg.retarget[1] : cfg.retarget;
  const out = (p) => isOutside(K, B, p);

  const foeOf = (e) => {
    const f = nearestFoe(K, e, e.aggro);
    if (!f || flatDist(f.position, homeOf(e)) > cfg.leash + 2) return null;
    return f;
  };

  const blockable = (e, t, d) => {
    const b = cfg.block;
    if (!b || !t?.machine?.is?.('attack') || d > (t.atk?.reach ?? 2) + 1.2) return false;
    const dx = t.position.x - e.position.x;
    const dz = t.position.z - e.position.z;
    const f = { x: -Math.sin(e.yaw), z: -Math.cos(e.yaw) };
    const dot = (f.x * dx + f.z * dz) / (Math.hypot(dx, dz) || 1);
    return (Math.acos(Math.max(-1, Math.min(1, dot))) * 180) / Math.PI <= (b.front ?? 120) / 2;
  };

  const guard = {
    enter(e) {
      play(K, e, 'idle', {});
    },
    update(e, dt, m) {
      const home = homeOf(e);
      const d = flatDist(e.position, home);
      if ((e.retarget -= dt) <= 0) {
        e.retarget = every;
        e.target = foeOf(e);
        if (e.target) return void m.go('engage');
      }
      if (d > 0.6) {
        const crossing = B ? out(e.position) !== out(home) : false;
        const goal = crossing ? crossGoal(K, B, e.position) : home;
        walk(K, e, goal, e.speed, dt, { rate: 8, stopAt: crossing ? 0.1 : undefined });
        play(K, e, 'walk', { rate: 1.1 });
      } else {
        const face = home.yaw !== undefined && !B ? yawPoint(e, home.yaw) : outward(B, e.position);
        turnTo(K, e, face, 3, dt);
        idle(K, e, dt);
        play(K, e, 'idle', {});
      }
    },
  };

  const engage = {
    enter(e) {
      play(K, e, 'walk', { rate: 1.3 });
    },
    update(e, dt, m) {
      const t = e.target;
      if (!t?.alive || t.dead || flatDist(t.position, homeOf(e)) > cfg.leash + 2) {
        e.target = null;
        return void m.go('guard');
      }
      if ((e.retarget -= dt) <= 0) {
        e.retarget = cfg.engageRetarget;
        const near = foeOf(e);
        if (near && flatDist(near.position, e.position) + 1 < flatDist(t.position, e.position)) {
          e.target = near;
        }
      }
      const d = flatDist(e.position, t.position);
      if (e.cooldown > 0 && blockable(e, t, d)) return void m.go('block');
      if (d < e.cue.reach + (t.radius ?? 0.3) - 0.15) {
        turnTo(K, e, t.position, 10, dt);
        idle(K, e, dt);
        if (e.cooldown <= 0) m.go('swing');
        return;
      }
      const sameSide = B ? out(e.position) === out(t.position) : true;
      if (cfg.brace && sameSide && t.tags?.has?.(cfg.brace.vsTag) && d < e.cue.reach + 3) {
        turnTo(K, e, t.position, 10, dt);
        idle(K, e, dt);
        play(K, e, cfg.brace.role ?? 'brace', {});
        return;
      }
      const goal = sameSide ? t.position : crossGoal(K, B, e.position);
      walk(K, e, goal, e.speed * 1.15, dt, { rate: 9, stopAt: 0.1 });
    },
  };

  const swing = {
    enter(e) {
      start(K, e, attackOf(K, e, cfg).role, { rate: cfg.swingRate });
    },
    update(e, dt, m) {
      const a = attackOf(K, e, cfg);
      if (e.target?.alive && e.clip.t < e.cue.from) turnTo(K, e, e.target.position, 8, dt);
      idle(K, e, dt);
      const span = tick(K, e, dt);
      if (crossed(e.cue.from, span)) {
        const hits =
          K.combat?.sweep?.(e, {
            reach: Math.max(e.cue.reach, a.reach),
            arcDeg: e.cue.arcDeg,
            damage: e.cue.damage * cfg.damageScale,
            knock: a.knock,
            kind: a.kind,
          }) ?? [];
        for (const v of hits) K.combat?.impact?.(e, v);
      }
      if (done(K, e)) {
        e.cooldown = jittered(K.rng('ai'), a.cooldown, cfg.jitter);
        m.go(e.target?.alive ? 'engage' : 'guard');
      }
    },
  };

  const flinch = {
    enter(e, m, info) {
      play(K, e, info?.heavy ? 'hit.heavy' : 'hit.light', { loop: false, restart: true });
      const r = reactOf(e);
      e.staggerT = info?.heavy ? r.heavyStagger : r.stagger;
    },
    update(e, dt, m) {
      e.staggerT -= dt;
      idle(K, e, dt);
      if (e.staggerT <= 0) m.go(e.target?.alive ? 'engage' : 'guard');
    },
  };

  const block = {
    enter(e) {
      const base = e.unit?.spec?.health?.resist ?? e.resist ?? {};
      const k = 1 - (cfg.block.reduce ?? 0.6);
      e.resistBase = e.resist;
      e.resist = { ...base };
      for (const kind of BLOCK_KINDS) e.resist[kind] = (base[kind] ?? 1) * k;
      e.blocking = true;
      play(K, e, cfg.block.role ?? 'block', {});
    },
    exit(e) {
      e.resist = e.resistBase;
      e.blocking = false;
    },
    update(e, dt, m) {
      const t = e.target;
      if (t?.alive) turnTo(K, e, t.position, 10, dt);
      idle(K, e, dt);
      const d = t ? flatDist(e.position, t.position) : Infinity;
      if (!t?.alive || t.dead || m.time > 1.2 || !blockable(e, t, d)) {
        m.go(t?.alive && !t.dead ? 'engage' : 'guard');
      }
    },
  };

  return {
    id: 'guard',
    initial: 'guard',
    states: { guard, engage, swing, flinch, block },
    busy: ['swing'],
    hurt(e, amount, info, m) {
      const r = reactOf(e);
      if (r.superArmor) return;
      if (m.is('swing', 'block') && amount < r.heavyAt) return;
      m.go('flinch', { heavy: amount >= r.heavyAt });
      if (cfg.retaliate && !e.target && info?.from && isFoeOf(K, e, info.from)) {
        e.target = info.from;
      }
    },
    attach(e) {
      e.post ??= { x: e.position.x, z: e.position.z, yaw: e.yaw };
      const aggro = metaNumber(e.hooks, /aggro/i, cfg.aggro);
      e.aggro = aggro < 40 ? Math.min(aggro, cfg.aggro + 4) : cfg.aggro;
      const a = attackOf(K, e, cfg);
      e.cue = cueOf(e.hooks, clipOf(K, e, a.role), {
        from: a.from,
        damage: a.damage,
        arcDeg: a.arcDeg,
        reach: a.reach,
      });
      if (e.retarget === undefined) e.retarget = 0;
    },
  };
};

const yawPoint = (e, yaw) => ({
  x: e.position.x - Math.sin(yaw) * 5,
  z: e.position.z - Math.cos(yaw) * 5,
});
