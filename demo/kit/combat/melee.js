import { offFacingDeg, vfxYaw } from '../util/math.js';
import { cueOf } from '../util/hooks.js';
import { blast } from './blast.js';

/**
 * Kit module `combat` (contract §6.2): siege `meleeSweep` (`sweep`), `meleeImpact`
 * (`impact`), the cue lookup of an attack spec (`strikeCue`) and the radial `blast`.
 * With neutral modifiers the maths is verbatim. Modifiers: the attacker's status `damage`
 * mod and its archetype `bonusVs: { tag: mult }` against victims carrying that tag.
 * Emits `combat:hit { attacker, victims, ability }` when a sweep lands.
 */

export const createCombat = (K) => {
  const foesOf = (e) => K.factions?.foes(e) ?? [];

  /** Outgoing damage of `attacker` against `victim` (identity without modifiers). */
  const outgoing = (attacker, victim, damage) => {
    let n = damage;
    const m = K.status?.mods?.(attacker)?.damage;
    if (Number.isFinite(m) && m !== 1) n *= m;
    const bonus = attacker?.unit?.spec?.bonusVs;
    if (bonus && victim?.tags) {
      for (const [tag, mult] of Object.entries(bonus)) if (victim.tags.has(tag)) n *= mult;
    }
    return n;
  };

  /**
   * Siege `meleeSweep`: every live foe within `reach` (plus its radius), within 2 m of
   * height and inside `arcDeg` of the attacker's facing takes `damage`. Returns victims.
   */
  const sweep = (
    attacker,
    { reach, arcDeg, damage, knock = 1.6, kind = 'melee', ability } = {},
  ) => {
    const hits = [];
    for (const f of foesOf(attacker)) {
      if (f.dead) continue;
      const dx = f.position.x - attacker.position.x;
      const dz = f.position.z - attacker.position.z;
      if (Math.hypot(dx, dz) > reach + (f.radius ?? 0.3)) continue;
      if (Math.abs(f.position.y - attacker.position.y) > 2) continue;
      if (offFacingDeg(attacker.yaw, dx, dz) > arcDeg / 2) continue;
      const info = { from: attacker, kind, knock };
      if (ability != null) info.ability = ability;
      const dealt = K.health.hurt(f, outgoing(attacker, f, damage), info);
      if (dealt > 0 || f.dead) hits.push(f);
    }
    if (hits.length) K.emit('combat:hit', { attacker, victims: hits, ability: ability ?? null });
    return hits;
  };

  /**
   * Cue of an attack spec `{ role, cue: { from, damage, arcDeg, reach, knockback } }` for the
   * clip the role resolves to (compiled hook cue first, spec numbers as fallback). `to` is
   * the compiled cue end (else `from + 0.16`); `sweepReach` is `max(cueReach, spec reach)`.
   */
  const strikeCue = (e, attack = {}) => {
    const fb = attack.cue ?? {};
    const clip = attack.clip ?? K.anim?.clip?.(e, attack.role) ?? attack.role;
    const c = cueOf(e.hooks, clip, {
      from: fb.from ?? 0.48,
      damage: fb.damage ?? 10,
      arcDeg: fb.arcDeg ?? 110,
      reach: fb.reach ?? 1.6,
      knockback: fb.knockback,
    });
    c.to = (e.hooks?.cues || []).find((x) => x?.clip === clip)?.to ?? c.from + 0.16;
    c.sweepReach = Math.max(c.reach, attack.minReach ?? fb.reach ?? 0);
    return c;
  };

  /** Siege `meleeImpact`: sparks, slash sound (rate drawn on 'fx') and director interest. */
  const impact = (attacker, victim, { vfx = 'spark_cleave', sfx = 'sword_slash' } = {}) => {
    const p = victim.position;
    if (vfx) {
      K.fx.vfx(vfx, p, {
        lift: 1.1,
        yaw: vfxYaw(p.x - attacker.position.x, p.z - attacker.position.z),
        scale: 0.8,
      });
    }
    const rate = 0.9 + K.rng('fx').range(0, 0.25);
    if (sfx) K.fx.sound(sfx, p, { gain: 0.55, rate, minGap: 0.05 });
    if (attacker.isPlayer || victim.isPlayer) K.fx.interest('melee', p, 0.35, attacker, 2);
  };

  return {
    sweep,
    strikeCue,
    impact,
    outgoing,
    blast: (center, opts) => blast(K, center, opts),
  };
};

/** Kit module `combat` (file `combat/melee.js`). */
export default {
  id: 'combat',
  needs: ['units', 'factions', 'health'],
  install: (K) => createCombat(K),
};
