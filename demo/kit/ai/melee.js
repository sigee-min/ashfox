import { flatDist, offFacingDeg } from '../util/math.js';
import { cueOf } from '../util/hooks.js';
import {
  clipOf,
  crossed,
  done,
  foesOf,
  hi,
  hurt,
  idle,
  jittered,
  move,
  nearestFoe,
  play,
  seek,
  sound,
  start,
  tick,
  turnTo,
  walk,
} from './act.js';
import { barrierOf, breachGoal, isOutside, pick } from './target.js';

/**
 * Brain `melee` (contract §6.3), the siege GOBLIN verbatim: advance on the hold through the
 * gate or breaches, pick targets (the player preferred up close), a telegraphed swing with
 * a slow wind-up, attack tokens that ring the player when it is crowded, wall hacking and
 * stagger reactions. Options: `flank` (side approach), `pounce` (leap ability), specials
 * from `K.abilities.best`. Numbers come from cfg, the archetype `attacks` entry and `react`.
 */

const DEF = {
  aggro: 16,
  playerPref: 10,
  retarget: 0.5,
  maxOnTarget: 2,
  windup: 0.25,
  windupRate: 0.35,
  hackDamage: 7,
  hackRate: 0.9,
  jitter: [0.8, 1.2],
  stopAt: 0.2,
  propTag: 'wall',
};

/** The archetype attack this brain swings (siege numbers as fallback). */
export const attackOf = (K, e, cfg) => {
  if (e.atk) return e.atk;
  const spec = e.unit?.spec ?? {};
  const attacks = spec.attacks ?? {};
  const name = cfg.attack ?? Object.keys(attacks)[0];
  let a = attacks[name];
  if (!a) {
    const ab = (spec.abilities ?? []).map((id) => K.T.abilities?.[id]).find((x) => x?.role);
    a = ab
      ? {
          role: ab.role,
          cue: ab.cue ?? { from: ab.release ?? 0.2, damage: ab.damage },
          cooldown: ab.cooldown,
          knock: ab.knock,
          windup: ab.windup,
        }
      : { role: 'attack.slash' };
  }
  const cue = a.cue ?? {};
  e.atk = {
    role: a.role ?? 'attack.slash',
    from: cue.from ?? 0.2,
    damage: cue.damage ?? 13,
    arcDeg: cue.arcDeg ?? 110,
    reach: cue.reach ?? 1.7,
    knock: a.knock ?? 2.2,
    cooldown: a.cooldown ?? 1.4,
    windup: a.windup ?? cfg.windup,
    kind: a.kind ?? 'melee',
    sfx: a.sfx ?? null,
  };
  return e.atk;
};

const zOf = (v) => (typeof v === 'number' ? v : v?.z);

export const meleeBrain = (raw, K) => {
  const cfg = { ...DEF, ...raw };
  const B = barrierOf(K, cfg);
  const every = hi(cfg.retarget, DEF.retarget);
  const rng = () => K.rng('ai');
  const prefer = { player: { within: cfg.playerPref, bonus: 4 } };
  const pickOf = (e) => pick(K, e, { aggro: cfg.aggro, prefer, barrier: B });
  const wallOk = (w) => Boolean(w?.alive);
  const nearestWall = (p, max) => K.props?.nearest?.(p, cfg.propTag, max) ?? null;
  const lineAt = (x) =>
    B ? (B.axis === 'x' ? { x: B.at + B.outside, z: x } : { x, z: B.at + B.outside }) : null;
  const wallSpot = (w) => lineAt(B?.axis === 'x' ? w.position.z : w.position.x) ?? w.position;
  const chargeZ = zOf(cfg.chargeUntil);
  const raidZ = zOf(cfg.raid);
  const out = (p) => isOutside(K, B, p);

  const checkRaid = (e) => {
    if (raidZ === undefined || e.raided || e.position.z > raidZ) return;
    e.raided = true;
    K.flow?.send?.('raid', e);
  };

  const goalOf = (e) => {
    if (B && out(e.position)) {
      if (e.hacker && e.wall && !e.wall.broken) return wallSpot(e.wall);
      return breachGoal(K, B, e);
    }
    const h = e.order ?? cfg.goal ?? K.focus;
    return { x: h.x + (e.lane || 0) * 4, z: h.z };
  };

  const advance = {
    enter(e) {
      play(K, e, 'walk', { rate: 1.6 });
    },
    update(e, dt, m) {
      checkRaid(e);
      if ((e.retarget -= dt) <= 0) {
        e.retarget = every;
        // A raider that reached the hold with no one near goes back to the fight.
        e.target = pickOf(e) ?? (e.raided ? nearestFoe(K, e, Infinity) : null);
        if (e.hacker && !e.wall?.alive) e.wall = nearestWall(e.position, 12);
      }
      if (e.target?.alive && !e.target.dead) return void m.go('engage');
      const charging = chargeZ !== undefined && e.position.z > chargeZ;
      const goal = goalOf(e);
      if (e.hacker && wallOk(e.wall) && B && out(e.position)) {
        if (flatDist(e.position, wallSpot(e.wall)) < 1.1) return void m.go('hack');
      }
      const speed = charging ? (cfg.charge ?? e.unit?.spec?.move?.charge ?? e.speed) : e.speed;
      walk(K, e, goal, speed, dt, { rate: 8, stopAt: cfg.stopAt });
    },
  };

  const engage = {
    enter(e) {
      play(K, e, 'walk', { rate: 1.6 });
    },
    update(e, dt, m) {
      checkRaid(e);
      const t = e.target;
      if (!t?.alive || t.dead) return void m.go('advance');
      if ((e.retarget -= dt) <= 0) {
        e.retarget = every;
        const next = pickOf(e) ?? (e.raided ? t : null);
        if (next && next !== t) e.target = next;
        if (!next) return void m.go('advance');
      }
      const a = attackOf(K, e, cfg);
      const d = flatDist(e.position, t.position);
      const goal = B && out(e.position) !== out(t.position) ? breachGoal(K, B, e) : t.position;
      const waiting = t.isPlayer && K.ai.tokens.count(t) >= cfg.maxOnTarget;
      if (waiting && d < a.reach + 1.6 && goal === t.position) {
        // Too many blades on the player already: circle at a menacing distance.
        const side = e.lane >= 0 ? 1 : -1;
        const ox = (e.position.x - t.position.x) / (d || 1);
        const oz = (e.position.z - t.position.z) / (d || 1);
        const ring = {
          x: t.position.x + (ox - oz * side * 0.6) * 2.9,
          z: t.position.z + (oz + ox * side * 0.6) * 2.9,
        };
        const v = seek(K, e, ring, 1.6, { stopAt: 0.2 });
        turnTo(K, e, t.position, 8, dt);
        move(K, e, v.x, v.z, dt);
        return;
      }
      if (d < a.reach + (t.radius ?? 0.3) - 0.1 && goal === t.position) {
        turnTo(K, e, t.position, 10, dt);
        idle(K, e, dt);
        const off = offFacingDeg(e.yaw, t.position.x - e.position.x, t.position.z - e.position.z);
        if (e.cooldown <= 0 && off < 40) m.go(special(e, t) ? 'special' : 'attack');
        return;
      }
      if (cfg.pounce && e.cooldown <= 0 && goal === t.position && pounceReady(e, d)) {
        return void m.go('special', cfg.pounce.ability);
      }
      let to = goal;
      if (cfg.flank && goal === t.position && d > 4) {
        const side = e.lane >= 0 ? 1 : -1;
        to = { x: t.position.x - ((t.position.z - e.position.z) / d) * side * 3, z: t.position.z };
      }
      walk(K, e, to, e.speed, dt, { rate: 9, stopAt: cfg.stopAt });
    },
  };

  const pounceReady = (e, d) => {
    const p = cfg.pounce;
    return d < (p.range ?? 6) && d > 2.5 && p.ability && K.abilities?.ready?.(e, p.ability);
  };

  /** Ability id of a ready special (abilities that are not this brain's plain swing). */
  const special = (e, t) => {
    if (cfg.specials === false || !K.abilities?.best) return null;
    const id = K.abilities.best(e, { target: t, exclude: cfg.attack });
    if (id) e.special = id;
    return id;
  };

  const attack = {
    enter(e) {
      const a = attackOf(K, e, cfg);
      e.cue = cueOf(e.hooks, clipOf(K, e, a.role), {
        from: a.from,
        damage: a.damage,
        arcDeg: a.arcDeg,
        reach: a.reach,
      });
      start(K, e, a.role, { rate: cfg.windupRate });
      e.windup = a.windup;
      K.ai.tokens.take(e.target, e);
      if (a.sfx) sound(K, a.sfx, e.position, { gain: 0.18, rate: 1.5, minGap: 0.15 });
    },
    exit(e) {
      K.ai.tokens.free(e);
    },
    update(e, dt, m) {
      const a = attackOf(K, e, cfg);
      if (e.windup > 0) {
        e.windup -= dt;
        if (e.target?.alive) turnTo(K, e, e.target.position, 6, dt);
        if (e.windup <= 0) {
          e.clip.rate = 1;
          play(K, e, a.role, { rate: 1, loop: false });
        }
      }
      const span = tick(K, e, dt);
      if (crossed(e.cue.from, span)) strike(e, a);
      idle(K, e, dt);
      if (done(K, e)) {
        e.cooldown = jittered(rng(), a.cooldown, cfg.jitter);
        m.go(e.target?.alive ? 'engage' : 'advance');
      }
    },
  };

  /** The swing lands: whoever is still in reach and inside the arc (i-frames permitting). */
  const strike = (e, a) => {
    const reach = Math.max(e.cue.reach, a.reach);
    for (const f of foesOf(K, e)) {
      if (f.dead) continue;
      const dx = f.position.x - e.position.x;
      const dz = f.position.z - e.position.z;
      if (Math.hypot(dx, dz) > reach + (f.radius ?? 0.3)) continue;
      if (offFacingDeg(e.yaw, dx, dz) > e.cue.arcDeg / 2) continue;
      const info = { from: e, kind: a.kind, knock: a.knock };
      if (hurt(K, f, a.damage, info) > 0) K.combat?.impact?.(e, f);
    }
  };

  const hack = {
    enter(e) {
      start(K, e, attackOf(K, e, cfg).role, { rate: cfg.hackRate });
    },
    update(e, dt, m) {
      const w = e.wall;
      if (!w?.alive || w.broken) return void m.go('advance');
      turnTo(K, e, w.position, 8, dt);
      idle(K, e, dt);
      const span = tick(K, e, dt);
      if (crossed(0.25, span)) {
        K.props?.damage?.(w, cfg.hackDamage, { from: e });
        sound(K, attackOf(K, e, cfg).sfx, w.position, { gain: 0.25, rate: 0.6, minGap: 0.2 });
      }
      if (done(K, e)) start(K, e, attackOf(K, e, cfg).role, { rate: cfg.hackRate });
      if ((e.retarget -= dt) <= 0) {
        e.retarget = every;
        const t = pickOf(e);
        if (t && flatDist(e.position, t.position) < 5) {
          e.target = t;
          m.go('engage');
        }
      }
    },
  };

  const specialState = {
    enter(e, m, id) {
      const ab = id ?? e.special;
      e.special = null;
      const ok = K.abilities?.use?.(e, ab, { target: e.target }) ?? false;
      e.specialT = ok ? Math.max(0.3, (K.T.abilities?.[ab]?.recover ?? 0) + 0.6) : 0;
    },
    update(e, dt, m) {
      e.specialT -= dt;
      idle(K, e, dt);
      if (e.specialT <= 0) m.go(e.target?.alive ? 'engage' : 'advance');
    },
  };

  return {
    id: 'melee',
    initial: 'advance',
    states: { advance, engage, attack, hack, stagger: staggerState(K), special: specialState },
    busy: ['attack', 'special'],
    hurt(e, amount, info, m) {
      const r = reactOf(e);
      if (r.superArmor) return;
      if (m.is('attack') && e.windup <= 0 && amount < r.heavyAt && r.armorDuringSwing) return;
      const heavy = amount >= r.heavyAt;
      m.go('stagger', { heavy, time: heavy ? r.heavyStagger : r.stagger });
      if (info?.from && !e.target?.dead && isFoeOf(K, e, info.from)) e.target = info.from;
    },
    attach(e) {
      if (e.hacker === undefined && cfg.hackChance) e.hacker = rng().chance(cfg.hackChance);
      if (e.retarget === undefined) e.retarget = 0;
    },
  };
};

/** Hit reactions of the archetype (`react`), siege goblin numbers as defaults. */
export const reactOf = (e) => {
  const r = e.unit?.spec?.react ?? {};
  return {
    stagger: r.stagger ?? 0.35,
    heavyAt: r.heavyAt ?? 25,
    heavyStagger: r.heavyStagger ?? 0.5,
    armorDuringSwing: r.armorDuringSwing ?? true,
    superArmor: Boolean(r.superArmor),
  };
};

export const isFoeOf = (K, e, f) => {
  if (!f || f === e) return false;
  if (K.factions?.isFoe) return K.factions.isFoe(e, f);
  return Boolean(f.faction && e.faction && f.faction !== e.faction);
};

/** Shared `stagger` state: a hit clip, then back to engage (live target) or `next`. */
export const staggerState = (K, next = 'advance') => ({
  enter(e, m, info) {
    play(K, e, info?.heavy ? 'hit.heavy' : 'hit.light', { loop: false, restart: true, fade: 0.05 });
    e.staggerT = info?.time ?? reactOf(e).stagger;
  },
  update(e, dt, m) {
    e.staggerT -= dt;
    idle(K, e, dt);
    if (e.staggerT <= 0) m.go(e.target?.alive ? 'engage' : next);
  },
});
