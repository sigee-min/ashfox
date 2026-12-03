import { flatDist } from '../util/math.js';
import { muzzleOf } from '../util/hooks.js';
import {
  crossed,
  done,
  foesOf,
  idle,
  interest,
  jittered,
  nearestFoe,
  sound,
  start,
  tick,
  turnTo,
  play,
} from './act.js';
import { aimShot, gravityOf } from '../combat/ballistic.js';
import { barrierOf, outward } from './target.js';

/**
 * Brain `caster` (contract §6.3), the siege MAGE verbatim: stand back, lob leading shots
 * over the barrier every `castEvery`, and on an order (the `delegate` ability, or its own
 * `burst.foesWithin` trigger) channel, then release the burst ability at a point.
 */

const DEF = {
  range: 42,
  castEvery: 3.4,
  jitter: [0.85, 1.2],
  release: 0.45,
  castRate: 1.1,
  muzzle: 2.1,
  aimY: 1.1,
  shot: 'firebolt',
  sfx: null,
};

const BURST = { channel: 1.6, release: 0.35, after: 1 };

export const casterBrain = (raw, K) => {
  const cfg = { ...DEF, ...raw };
  const burstCfg = { ...BURST, ...(cfg.burst || {}) };
  const B = barrierOf(K, cfg);
  const muzzle = (e) => [e.position.x, e.position.y + cfg.muzzle, e.position.z];
  const top = () => {
    const over = cfg.over ?? null;
    if (over == null) return -Infinity;
    return [].concat(over).reduce((a, b) => a + b, K.L?.baseY ?? 0);
  };

  /** Own burst trigger: enough foes bunched around the nearest one (or `near`). */
  const burstSpot = (e, t) => {
    const fw = burstCfg.foesWithin;
    const id = burstCfg.ability;
    if (!fw || !id || !K.abilities?.ready?.(e, id)) return null;
    const c = burstCfg.near ?? t?.position;
    if (!c) return null;
    let n = 0;
    for (const f of foesOf(K, e)) if (!f.dead && flatDist(f.position, c) <= fw[0]) n += 1;
    return n >= fw[1] ? { x: c.x, y: c.y ?? e.position.y, z: c.z } : null;
  };

  const idleState = {
    enter(e) {
      play(K, e, 'idle', {});
    },
    update(e, dt, m) {
      idle(K, e, dt);
      if (e.cooldown > 0) return;
      const t = nearestFoe(K, e, cfg.range);
      if (!t) {
        turnTo(K, e, outward(B, e.position), 2, dt);
        return;
      }
      e.target = t;
      const spot = burstSpot(e, t);
      if (spot) {
        K.abilities.spend?.(e, burstCfg.ability);
        return void m.go('channel', spot);
      }
      m.go('cast');
    },
  };

  const cast = {
    enter(e) {
      start(K, e, 'cast', { rate: cfg.castRate });
    },
    update(e, dt, m) {
      const t = e.target;
      if (t?.alive) turnTo(K, e, t.position, 7, dt);
      idle(K, e, dt);
      const span = tick(K, e, dt);
      if (crossed(cfg.release, span) && t?.alive && !t.dead) {
        const shot = K.T.shots?.[cfg.shot] ?? {};
        const from = muzzle(e);
        const sol = aimShot(from, t, {
          speed: shot.speed ?? 26,
          g: gravityOf(shot),
          aimY: cfg.aimY,
          barrier: B,
          shooterPos: e.position,
          wallTop: top(),
        });
        if (sol) {
          const spread = ((e.spreadDeg * Math.PI) / 180) * K.rng('ai').spread(1);
          const c = Math.cos(spread);
          const s = Math.sin(spread);
          const v = [sol.v[0] * c - sol.v[2] * s, sol.v[1], sol.v[0] * s + sol.v[2] * c];
          K.shots?.fire?.(cfg.shot, e, muzzle(e), v);
          if (cfg.sfx) sound(K, cfg.sfx, e.position, { gain: 0.3, rate: 1.2, minGap: 0.1 });
        }
      }
      if (done(K, e)) {
        e.cooldown = jittered(K.rng('ai'), cfg.castEvery, cfg.jitter);
        m.go('idle');
      }
    },
  };

  const channel = {
    enter(e, m, at) {
      e.burstAt = at;
      e.burstBy = at?.by ?? null;
      start(K, e, 'channel', { loop: true });
      e.channelT = burstCfg.channel;
      if (cfg.sfx) sound(K, cfg.sfx, e.position, { gain: 0.5, rate: 0.7 });
      interest(K, 'channel', e.position, 0.6, e, 2);
      K.emit('caster:channel', { e, at });
    },
    update(e, dt, m) {
      turnTo(K, e, e.burstAt, 6, dt);
      idle(K, e, dt);
      e.channelT -= dt;
      if (e.channelT <= 0) m.go('burst');
    },
  };

  const burst = {
    enter(e) {
      start(K, e, 'burst', { rate: 1 });
    },
    update(e, dt, m) {
      idle(K, e, dt);
      const span = tick(K, e, dt);
      if (crossed(burstCfg.release, span) && burstCfg.ability) {
        const at = e.burstAt;
        const by = e.burstBy ?? K.units?.player ?? e;
        K.abilities?.run?.(e, burstCfg.ability, { at, by });
      }
      if (done(K, e)) {
        e.cooldown = burstCfg.after;
        m.go('idle');
      }
    },
  };

  return {
    id: 'caster',
    initial: 'idle',
    states: { idle: idleState, cast, channel, burst },
    busy: ['channel', 'burst'],
    attach(e) {
      e.post ??= { x: e.position.x, z: e.position.z, yaw: e.yaw };
      e.spreadDeg = Number(muzzleOf(e.hooks)?.spread) || 2;
      if (e.cooldown === undefined) e.cooldown = 0;
    },
  };
};
