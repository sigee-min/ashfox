/**
 * Radial blast (contract §6.2), siege `blast` verbatim: hurts live units of the listed
 * factions (falloff to `falloff` at the rim, the attacker's own faction at half unless it
 * is the player), damages intact destructible props in registration order (siege
 * `S.walls`), then throws debris and corpses with `physics.explode`. Exposed as
 * `K.combat.blast`. Returns the number of units that took damage.
 */

const centreOf = (center) =>
  Array.isArray(center)
    ? { c: { x: center[0], y: center[1], z: center[2] }, arr: center }
    : {
        c: { x: center.x, y: center.y ?? 0, z: center.z },
        arr: [center.x, center.y ?? 0, center.z],
      };

/** Default faction order: the factions table order (siege: horde, then defenders). */
const defaultFactions = (K) => K.factions?.order?.() ?? ['horde', 'defenders'];

export const blast = (K, center, opts = {}) => {
  const {
    radius,
    damage,
    from = null,
    factions = defaultFactions(K),
    impulse = 6,
    falloff = 0.35,
    propTag,
    status = null,
    ability = null,
  } = opts;
  const propDamage = opts.propDamage ?? opts.wallDamage ?? 0;
  const { c, arr } = centreOf(center);
  const hurt = K.health?.hurt;
  let count = 0;
  const hits = [];
  for (const faction of factions) {
    const list = K.factions?.members
      ? K.factions.members(faction)
      : K.store.with('unit').filter((u) => u.faction === faction);
    for (const e of list) {
      if (e.dead || e.alive === false) continue;
      const d = Math.hypot(e.position.x - c.x, e.position.y + 1 - c.y, e.position.z - c.z);
      if (d > radius + (e.radius ?? 0.3)) continue;
      const k = 1 - (1 - falloff) * Math.min(1, d / radius);
      const scale = e.faction === from?.faction && !e.isPlayer ? 0.5 : 1;
      const dealt = hurt
        ? hurt(e, damage * k * scale, {
            from: from || { position: c },
            kind: 'blast',
            knock: 5 * k,
            ability,
          })
        : 0;
      if (dealt > 0) {
        count += 1;
        hits.push(e);
        if (status?.id && !e.dead) K.status?.apply(e, status.id, { dur: status.dur, src: from });
      }
    }
  }
  if (propDamage > 0 && K.props) {
    for (const w of K.props.list(propTag)) {
      if (w.broken) continue;
      const d = Math.hypot(w.position.x - c.x, w.position.z - c.z);
      if (d > radius) continue;
      K.props.damage(w, propDamage * (1 - 0.5 * (d / radius)), { from, blastAt: c });
    }
  }
  K.svc.physics.explode?.({ center: arr, radius: radius * 1.3, impulse, massScale: true });
  K.emit('combat:blast', { at: c, radius, hits: count, victims: hits, from });
  return count;
};
