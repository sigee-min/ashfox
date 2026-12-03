import { groundAt, layoutName } from './layout.js';
import { finite } from '../util/math.js';

/**
 * Placeables (contract §6.4): buyable props on layout point-group slots (barricades,
 * braziers). `slots(group)` lists `{ id, x, z, yaw, used }` for a group (a resolved layout
 * group or its name); `place(group, unit, slotId?)` builds `T.props[unit]` on the given or
 * first free slot through `props.destructible` and marks the slot used until the prop
 * breaks or despawns. Without the props module it spawns a plain prop entity so the
 * meta-game still works headless. Emits `place:put {group, slot, prop}`.
 */

const nameOf = (group) => (typeof group === 'string' ? layoutName(group) : (group?.name ?? null));

export const createPlace = (K) => {
  const groups = new Map();

  const groupOf = (ref) => {
    const name = nameOf(ref);
    if (!name) return null;
    if (groups.has(name)) return groups.get(name);
    const pts = Array.isArray(ref) ? ref : K.L?.has?.(name) ? K.L.group(name) : null;
    if (!pts) return null;
    const slots = pts.map((p, i) => ({
      id: `${name}.${i}`,
      x: p.x,
      z: p.z,
      yaw: finite(p.yaw) ? p.yaw : 0,
      used: null,
    }));
    const g = { name, slots };
    groups.set(name, g);
    return g;
  };

  const slots = (ref) => groupOf(ref)?.slots.map((s) => ({ ...s, used: Boolean(s.used) })) ?? [];

  const free = (ref, slotId) => {
    const g = groupOf(ref);
    if (!g) return null;
    if (slotId != null) {
      const s = g.slots.find((x) => x.id === slotId);
      return s && !s.used ? s : null;
    }
    return g.slots.find((s) => !s.used) ?? null;
  };

  const build = (unit, s) => {
    const def = K.T.props?.[unit] ?? {};
    if (K.props?.destructible) {
      return K.props.destructible({ ...def, at: { x: s.x, z: s.z }, yaw: s.yaw });
    }
    const y = groundAt(K, s.x, s.z);
    const hp = def.hp ?? 1;
    return K.game.spawn({
      kind: unit,
      model: Array.isArray(def.model) ? def.model[0] : (def.model ?? unit),
      tags: ['prop', ...(def.tags || [])],
      position: { x: s.x, y, z: s.z },
      yaw: s.yaw,
      hp,
      maxHp: hp,
    });
  };

  const place = (ref, unit, slotId) => {
    const g = groupOf(ref);
    const s = free(ref, slotId);
    if (!g || !s) return null;
    const prop = build(unit, s);
    if (!prop) return null;
    s.used = prop;
    K.emit('place:put', { group: g.name, slot: s.id, prop });
    return prop;
  };

  const release = (prop) => {
    for (const g of groups.values()) {
      for (const s of g.slots) if (s.used === prop) s.used = null;
    }
  };

  const offs = [
    K.on('prop:broken', ({ p } = {}) => release(p)),
    K.on('unit:despawn', ({ e } = {}) => release(e)),
  ];

  return {
    slots,
    free,
    place,
    release,
    used: (ref) => (groupOf(ref)?.slots ?? []).filter((s) => s.used).length,
    dispose: () => offs.forEach((off) => off()),
  };
};

/** Kit module `place`. */
export default {
  id: 'place',
  after: ['props'],
  install: (K) => createPlace(K),
  dispose: (K) => K.place?.dispose?.(),
};
