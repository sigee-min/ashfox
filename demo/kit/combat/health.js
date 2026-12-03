import { finite } from '../util/math.js';

/**
 * Kit module `health` (contract §6.2): hurt / heal / kill with armor, resistances, i-frames
 * and reactions. With every modifier at 1 (no status, no resist, no armor) `hurt` is the
 * siege `hurtActor` maths verbatim and `kill` reproduces `killActor` (capsule removal,
 * knock-away push, death clip, corpse, `unit:death`, despawn) in the same order.
 *
 * Archetype keys: `health: { hp, armor, resist: { kind: mult }, iframes }`,
 * `react: { stagger, heavyAt, heavyStagger, armorDuringSwing, superArmor }`, `knockScale`.
 * Entity hooks: `e.invulnerable()`, `e.onHurt(amount, info)` and `e.onDeath(info)`;
 * `e.deathClips` overrides the `death` role.
 */

const NO_PUSH = null;

/** Siege `killActor` push: away from `info.from`, stronger for blasts. */
export const deathPush = (e, info = {}) => {
  const from = info.from?.position;
  if (!from) return NO_PUSH;
  const dx = e.position.x - from.x;
  const dz = e.position.z - from.z;
  const d = Math.hypot(dx, dz) || 1;
  const k = info.kind === 'blast' ? 6 : 2.2;
  return { x: (dx / d) * k, y: info.kind === 'blast' ? 4 : 0.6, z: (dz / d) * k };
};

export const createHealth = (K) => {
  const { game } = K;

  /** Max hit points including the status `maxHp` modifier. */
  const maxHp = (e) => {
    const m = K.status?.mods?.(e)?.maxHp;
    return finite(m) && m !== 1 ? e.maxHp * m : e.maxHp;
  };

  /** Damage after damageTaken, resistance and armor (identity when all are neutral). */
  const scaled = (e, amount, kind) => {
    let n = amount;
    const taken = K.status?.mods?.(e)?.damageTaken;
    if (finite(taken) && taken !== 1) n *= taken;
    const r = kind != null ? e.resist?.[kind] : undefined;
    if (finite(r) && r !== 1) n *= r;
    if (finite(e.armor) && e.armor > 0) n = Math.max(0, n - e.armor);
    return n;
  };

  const kill = (e, info = {}) => {
    if (!e || e.dead) return false;
    e.hp = 0;
    if (K.body?.release) K.body.release(e);
    else if (e.kcc) {
      K.svc.physics.remove?.(e.kcc);
      e.kcc = null;
    }
    const push = deathPush(e, info);
    const opts = { loop: false, fade: 0.1, restart: true };
    const deathClip = e.deathClips
      ? (K.anim?.playRaw?.(e, e.deathClips, opts) ?? null)
      : (K.anim?.play?.(e, 'death', opts) ?? null);
    if (K.remains?.corpse) e.corpse = K.remains.corpse(e, { push, tip: !deathClip });
    if (K.units?.kill) K.units.kill(e, info);
    else {
      e.dead = true;
      K.store?.touch?.();
      K.emit('unit:death', { e, from: info.from ?? null, kind: info.kind ?? null, info });
    }
    game.despawn(e);
    return true;
  };

  const hurt = (e, amount, info = {}) => {
    if (!e?.alive || e.dead || !(amount > 0)) return 0;
    if (e.invulnerable?.()) return 0;
    const h = e.health;
    if (h && h.until > game.time) return 0;
    const n = scaled(e, amount, info.kind);
    if (!(n > 0)) return 0;
    const dealt = Math.min(e.hp, n);
    e.hp -= n;
    if (info.from?.position) {
      const dx = e.position.x - info.from.position.x;
      const dz = e.position.z - info.from.position.z;
      const d = Math.hypot(dx, dz) || 1;
      const k = (info.knock ?? 1.5) * (e.knockScale ?? 1);
      e.knock.x += (dx / d) * k;
      e.knock.z += (dz / d) * k;
    }
    if (h && h.iframes > 0) h.until = game.time + h.iframes;
    if (e.hp <= 0) {
      e.onDeath?.(info);
      kill(e, info);
    } else {
      e.onHurt?.(n, info);
      const heavyAt = h?.react?.heavyAt;
      K.emit('unit:hurt', { e, amount: n, info, heavy: finite(heavyAt) && n >= heavyAt });
    }
    K.emit('unit:damage', {
      e,
      amount: dealt,
      from: info.from || null,
      kind: info.kind ?? null,
      ability: info.ability ?? null,
    });
    return dealt;
  };

  const heal = (e, n, from = null) => {
    if (!e?.alive || e.dead || !(n > 0)) return 0;
    const add = Math.max(0, Math.min(maxHp(e) - e.hp, n));
    if (add > 0) {
      e.hp += add;
      K.emit('unit:heal', { e, amount: add, from });
    }
    return add;
  };

  return { hurt, heal, kill, maxHp, scaled, deathPush };
};

/** Kit module `health`. Component key `health` from the archetype `health` table. */
export default {
  id: 'health',
  needs: ['units'],
  install(K) {
    K.arch.component('health', (k, e, spec) => {
      const h = spec.health || {};
      if (finite(h.armor)) e.armor = h.armor;
      if (h.resist) e.resist = { ...h.resist };
      if (finite(spec.knockScale)) e.knockScale = spec.knockScale;
      e.knock ??= { x: 0, z: 0 };
      return { iframes: h.iframes ?? 0, until: -Infinity, react: spec.react ?? null };
    });
    return createHealth(K);
  },
};
