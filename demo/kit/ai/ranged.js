import { flatDist } from '../util/math.js';
import { done, idle, move, seek, start, tick, crossed, turnTo, walk, play, sound } from './act.js';
import { isFoeOf, reactOf, staggerState } from './melee.js';
import { barrierOf, breachGoal, crossGoal, homeOf, isOutside, pick } from './target.js';

/**
 * Brain `ranged` (contract §6.3): keep a firing distance inside `range: [min, max]`,
 * aim, loose a `volley` of `shot`s (ray bolts or lobbed shells, `high`/`over` passed to
 * `K.shots.fire`'s aim form), reload for `reloadSec`, and back off (`kite`) from foes that
 * close in. Units with a home (squad slot or post) hold it; others advance like `melee`.
 */

const DEF = {
  range: [5, 30],
  kite: 0,
  volley: 1,
  aimRole: 'aim',
  fireRole: 'fire',
  reloadRole: 'reload',
  reloadSec: 2,
  aimSec: 0.35,
  release: 0.2,
  retarget: 0.5,
  muzzle: 1.6,
  spreadDeg: 3,
  shot: 'arrow',
};

export const rangedBrain = (raw, K) => {
  const cfg = { ...DEF, ...raw };
  const [min, max] = Array.isArray(cfg.range) ? cfg.range : [0, cfg.range];
  const B = barrierOf(K, cfg);
  const every = Array.isArray(cfg.retarget) ? cfg.retarget[1] : cfg.retarget;
  const pickOf = (e) => pick(K, e, { aggro: max, barrier: B, sidePenalty: 0 });
  const guards = (e) => Boolean(e.member) || e.faction === K.units?.player?.faction;
  const kd = Math.max(cfg.kite, min);

  /** Where an idle shooter walks: home for squad members, else onwards to the goal. */
  const idleGoal = (e) => {
    const home = guards(e) ? homeOf(e) : null;
    if (home) {
      const crossing = B && isOutside(K, B, e.position) !== isOutside(K, B, home);
      return crossing ? crossGoal(K, B, e.position) : home;
    }
    if (B && isOutside(K, B, e.position) && e.faction !== K.units?.player?.faction) {
      return breachGoal(K, B, e);
    }
    return e.order ?? cfg.goal ?? e.post ?? K.focus;
  };

  const retarget = (e, dt) => {
    if ((e.retarget -= dt) > 0) return;
    e.retarget = every;
    e.target = pickOf(e);
  };

  const advance = {
    enter(e) {
      play(K, e, 'walk', {});
    },
    update(e, dt, m) {
      retarget(e, dt);
      if (e.target?.alive && !e.target.dead) return void m.go('engage');
      const goal = idleGoal(e);
      if (flatDist(e.position, goal) > 0.8) walk(K, e, goal, e.speed, dt, { rate: 8 });
      else idle(K, e, dt);
    },
  };

  const engage = {
    update(e, dt, m) {
      retarget(e, dt);
      const t = e.target;
      if (!t?.alive || t.dead) return void m.go('advance');
      const d = flatDist(e.position, t.position);
      const rested = K.game.time - (e.kiteAt ?? -99) > 3;
      if (kd > 0 && d < kd && rested) return void m.go('kite');
      if (d <= max && e.cooldown <= 0) {
        return void m.go('aim');
      }
      if (d > max && !guards(e)) {
        walk(K, e, t.position, e.speed, dt, { rate: 8 });
        return;
      }
      turnTo(K, e, t.position, 8, dt);
      idle(K, e, dt);
    },
  };

  const aim = {
    enter(e) {
      start(K, e, cfg.aimRole, { rate: 1 });
      e.aimT = cfg.aimSec;
    },
    update(e, dt, m) {
      const t = e.target;
      if (!t?.alive || t.dead) return void m.go('advance');
      turnTo(K, e, t.position, 10, dt);
      idle(K, e, dt);
      e.aimT -= dt;
      if (e.aimT <= 0) m.go('fire');
    },
  };

  const fire = {
    enter(e) {
      start(K, e, cfg.fireRole, { rate: 1 });
      e.shotDone = false;
    },
    update(e, dt, m) {
      idle(K, e, dt);
      const span = tick(K, e, dt);
      if (!e.shotDone && (crossed(cfg.release, span) || done(K, e))) {
        e.shotDone = true;
        loose(e);
      }
      if (done(K, e)) m.go('reload');
    },
  };

  const loose = (e) => {
    const t = e.target;
    if (!t?.alive || t.dead) return;
    const from = [e.position.x, e.position.y + cfg.muzzle, e.position.z];
    const rng = K.rng('ai');
    for (let i = 0; i < Math.max(1, cfg.volley); i += 1) {
      const aimAt = {
        target: i === 0 ? t : spreadTarget(e, t, cfg.spreadDeg * rng.spread(1)),
        lead: true,
        high: Boolean(cfg.high),
        over: cfg.over ?? (B ? B.name : undefined),
      };
      K.shots?.fire?.(cfg.shot, e, from, aimAt);
    }
    if (cfg.sfx) sound(K, cfg.sfx, e.position, { gain: 0.35, rate: 1, minGap: 0.05 });
  };

  const reload = {
    enter(e) {
      start(K, e, cfg.reloadRole, { rate: 1 });
      e.reloadT = cfg.reloadSec;
    },
    update(e, dt, m) {
      idle(K, e, dt);
      tick(K, e, dt);
      e.reloadT -= dt;
      if (e.reloadT <= 0) {
        e.cooldown = 0;
        m.go(e.target?.alive ? 'engage' : 'advance');
      }
    },
  };

  const kite = {
    enter(e) {
      play(K, e, 'run', {});
    },
    exit(e) {
      e.kiteAt = K.game.time;
    },
    update(e, dt, m) {
      const t = e.target;
      if (!t?.alive || t.dead) return void m.go('advance');
      const d = flatDist(e.position, t.position) || 1;
      const away = {
        x: e.position.x + ((e.position.x - t.position.x) / d) * 3,
        z: e.position.z + ((e.position.z - t.position.z) / d) * 3,
      };
      const v = seek(K, e, away, e.speed, { stopAt: 0.1 });
      turnTo(K, e, t.position, 6, dt);
      move(K, e, v.x, v.z, dt);
      if (d >= kd + 1.5 || m.time > 1.5) m.go('engage');
    },
  };

  return {
    id: 'ranged',
    initial: 'advance',
    states: { advance, engage, aim, fire, reload, kite, stagger: staggerState(K) },
    busy: ['fire'],
    hurt(e, amount, info, m) {
      const r = reactOf(e);
      if (r.superArmor || (m.is('fire') && amount < r.heavyAt)) return;
      const heavy = amount >= r.heavyAt;
      m.go('stagger', { heavy, time: heavy ? r.heavyStagger : r.stagger });
      if (!e.target && info?.from && isFoeOf(K, e, info.from)) e.target = info.from;
    },
    attach(e) {
      e.post ??= { x: e.position.x, z: e.position.z, yaw: e.yaw };
      if (e.retarget === undefined) e.retarget = 0;
      if (e.cooldown === undefined) e.cooldown = 0;
    },
  };
};

/** A stand-in target rotated `deg` around the shooter (volley spread; keeps the velocity). */
const spreadTarget = (e, t, deg) => {
  const a = (deg * Math.PI) / 180;
  const dx = t.position.x - e.position.x;
  const dz = t.position.z - e.position.z;
  const c = Math.cos(a);
  const s = Math.sin(a);
  return {
    position: {
      x: e.position.x + dx * c - dz * s,
      y: t.position.y,
      z: e.position.z + dx * s + dz * c,
    },
    velocity: t.velocity,
    radius: t.radius,
  };
};
