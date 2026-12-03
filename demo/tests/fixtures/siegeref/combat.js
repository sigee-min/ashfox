import { TUNE } from './tune.js';
import { hurtActor } from './actor.js';
import { damageWall } from './defences.js';
import { flatDist, interest, offFacingDeg, sound, vfx, vfxYaw } from './util.js';

/**
 * Combat helpers shared by every brain: who is hostile to whom, cue-window melee sweeps,
 * radial blasts, and the hit feedback the player feels (hitstop, shake, markers).
 */

export const HOSTILE = { defenders: 'horde', horde: 'defenders' };

export const foesOf = (S, e) => S.game.query(HOSTILE[e.faction] || 'none');

export const isFoe = (a, b) => Boolean(a && b && HOSTILE[a.faction] === b.faction);

/** Nearest live foe within `range` metres (flat), optionally inside a facing cone. */
export const nearestFoe = (S, e, range, coneDeg = 360, yaw = e.yaw) => {
  let best = null;
  let bestD = range;
  for (const f of foesOf(S, e)) {
    if (f.dead) continue;
    const d = flatDist(e.position, f.position) - (f.radius ?? 0.3);
    if (d > bestD) continue;
    if (coneDeg < 360) {
      const off = offFacingDeg(yaw, f.position.x - e.position.x, f.position.z - e.position.z);
      if (off > coneDeg / 2) continue;
    }
    bestD = d;
    best = f;
  }
  return best;
};

/**
 * Melee sweep in front of `attacker`: every foe within `reach` (plus its radius) and inside
 * `arcDeg` takes `damage`. Returns the list of victims.
 */
export const meleeSweep = (S, attacker, { reach, arcDeg, damage, knock = 1.6 }) => {
  const hits = [];
  for (const f of foesOf(S, attacker)) {
    if (f.dead) continue;
    const dx = f.position.x - attacker.position.x;
    const dz = f.position.z - attacker.position.z;
    if (Math.hypot(dx, dz) > reach + (f.radius ?? 0.3)) continue;
    if (Math.abs(f.position.y - attacker.position.y) > 2) continue;
    if (offFacingDeg(attacker.yaw, dx, dz) > arcDeg / 2) continue;
    const dealt = hurtActor(S, f, damage, { from: attacker, kind: 'melee', knock });
    if (dealt > 0 || f.dead) hits.push(f);
  }
  return hits;
};

/** Melee impact presentation: sparks, slash sound and director interest. */
export const meleeImpact = (S, attacker, victim) => {
  const p = victim.position;
  vfx(S, 'spark_cleave', p, {
    lift: 1.1,
    yaw: vfxYaw(p.x - attacker.position.x, p.z - attacker.position.z),
    scale: 0.8,
  });
  sound(S, 'sword_slash', p, { gain: 0.55, rate: 0.9 + S.rng.range(0, 0.25), minGap: 0.05 });
  if (attacker.isPlayer || victim.isPlayer) interest(S, 'melee', p, 0.35, attacker, 2);
};

/**
 * Radial blast: hurts actors of the listed factions (falloff to 35% at the rim), damages
 * walls, throws debris and corpses. `from` is credited for kills.
 */
export const blast = (S, center, opts) => {
  const {
    radius,
    damage,
    from = null,
    factions = ['horde', 'defenders'],
    wallDamage = 0,
    impulse = 6,
    falloff = 0.35,
  } = opts;
  const c = { x: center[0], y: center[1], z: center[2] };
  let count = 0;
  for (const faction of factions) {
    for (const e of S.game.query(faction)) {
      if (e.dead) continue;
      const d = Math.hypot(e.position.x - c.x, e.position.y + 1 - c.y, e.position.z - c.z);
      if (d > radius + (e.radius ?? 0.3)) continue;
      const k = 1 - (1 - falloff) * Math.min(1, d / radius);
      const scale = e.faction === from?.faction && !e.isPlayer ? 0.5 : 1;
      const dealt = hurtActor(S, e, damage * k * scale, {
        from: from || { position: c },
        kind: 'blast',
        knock: 5 * k,
      });
      if (dealt > 0) count += 1;
    }
  }
  if (wallDamage > 0) {
    for (const w of S.walls) {
      if (w.broken) continue;
      const d = Math.hypot(w.position.x - c.x, w.position.z - c.z);
      if (d > radius) continue;
      damageWall(S, w, wallDamage * (1 - 0.5 * (d / radius)), { from, blastAt: c });
    }
  }
  S.physics.explode({ center: center, radius: radius * 1.3, impulse, massScale: true });
  return count;
};

/** Brief slow-motion on a landed player hit, plus shake and a hit marker. */
export const hitFeedback = (S, victims) => {
  if (!victims.length) return;
  const { time, scale } = TUNE.player.hitstop;
  const killed = victims.some((v) => v.dead);
  S.hitstop = Math.max(S.hitstop, time * (killed ? 1.6 : 1));
  S.hitstopScale = scale;
  S.follow?.shake?.(killed ? 0.35 : 0.2);
  S.hud.hitMarker({ kill: killed });
};

/** Ticks the hitstop clock in real (unscaled) step time and sets `S.timeScale`. */
export const hitstopSystem = (S) => ({
  name: 'siege_hitstop',
  order: 5,
  fixedUpdate(game, dt) {
    if (S.hitstop > 0) {
      S.hitstop = Math.max(0, S.hitstop - dt);
      S.timeScale = S.hitstopScale ?? 0.05;
    } else {
      S.timeScale = 1;
    }
  },
});
