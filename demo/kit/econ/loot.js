import { groundAt } from '../world/layout.js';
import { flatDist, finite } from '../util/math.js';

/**
 * Loot (contract §6.4): on `unit:death` a unit's archetype `loot: { gold, chance, model }` is
 * rolled on the `'loot'` stream (chance first, then the amount) and dropped as a pickup
 * entity. Pickups within the magnet radius (`economy.magnet × progress/status magnet mods`)
 * fly to the player and are collected within 0.8 m (`econ.earn(n, 'loot')`). Pickups live
 * 30 s; at most 60 exist (the oldest goes first). Rigs come from the graphics rig pool on
 * the frame side only. Emits `loot:drop {e, amount}` and `loot:pickup {amount, by}`.
 */

const COLLECT = 0.8;
const LIFE = 30;
const MAX = 60;
const FLY_SPEED = 11;
const LIFT = 0.25;

const rollAmount = (rng, gold) => {
  if (Array.isArray(gold)) {
    const lo = Math.ceil(Math.min(gold[0], gold[1]));
    const hi = Math.floor(Math.max(gold[0], gold[1]));
    return hi <= lo ? lo : rng.int(lo, hi);
  }
  return finite(gold) ? Math.round(gold) : 0;
};

const firstModel = (K, model) => {
  if (typeof model === 'string') return model;
  if (!Array.isArray(model) || !model.length) return null;
  for (const id of model) if (K.svc.assets?.has?.('models', id)) return id;
  return model[0];
};

/** Magnet multiplier for the collector from status mods and progress perks. */
const magnetMul = (K, p) => {
  const s = K.status?.mods?.(p)?.magnet;
  const g = K.progress?.mod?.(p, 'magnet');
  return (finite(s) ? s : 1) * (finite(g) ? g : 1);
};

export const createLoot = (K, cfg = {}) => {
  const pickups = [];
  const collect = cfg.collect ?? COLLECT;
  const life = cfg.pickupLife ?? LIFE;
  const max = cfg.maxPickups ?? MAX;

  const remove = (e) => {
    const i = pickups.indexOf(e);
    if (i >= 0) pickups.splice(i, 1);
    if (e.alive !== false) K.game.despawn(e);
  };

  const drop = (at, amount, model = null) => {
    if (!(amount > 0) || !at) return null;
    const y = groundAt(K, at.x, at.z) + LIFT;
    const e = K.game.spawn({
      kind: 'pickup',
      tags: ['pickup', 'loot'],
      position: { x: at.x, y, z: at.z },
      pickup: { amount, born: K.game.time, model },
      rig: null,
    });
    e.onDespawn = () => {
      if (e.rig) K.svc.graphics?.rigs?.release?.(e.rig);
      e.rig = null;
    };
    K.store.attach(e);
    pickups.push(e);
    while (pickups.length > max) remove(pickups[0]);
    K.emit('loot:drop', { e, amount, at: { x: at.x, z: at.z } });
    return e;
  };

  const onDeath = ({ e }) => {
    const spec = e?.unit?.spec?.loot;
    if (!spec || e.isPlayer) return;
    const rng = K.rng('loot');
    const chance = spec.chance ?? 1;
    if (chance < 1 && !(rng.next() < chance)) return;
    const amount = rollAmount(rng, spec.gold ?? 0);
    drop(e.position, amount, firstModel(K, spec.model));
  };

  const step = (dt) => {
    const p = K.units?.player;
    const now = K.game.time;
    const radius = (cfg.magnet ?? 0) * (p ? magnetMul(K, p) : 1);
    for (const e of pickups.slice()) {
      if (now - e.pickup.born >= life) {
        remove(e);
        continue;
      }
      if (!p || p.dead || p.alive === false) continue;
      const d = flatDist(e.position, p.position);
      if (d <= collect) {
        const amount = e.pickup.amount;
        K.econ?.earn?.(amount, 'loot');
        remove(e);
        K.emit('loot:pickup', { amount, by: p });
        continue;
      }
      if (d <= radius) {
        const s = Math.min(d, FLY_SPEED * dt) / d;
        e.position.x += (p.position.x - e.position.x) * s;
        e.position.z += (p.position.z - e.position.z) * s;
        e.position.y = groundAt(K, e.position.x, e.position.z) + LIFT;
      }
    }
  };

  /** Frame side: binds pooled rigs and follows the sim position. */
  const frame = () => {
    const rigs = K.svc.graphics?.rigs;
    if (!rigs?.acquire) return;
    for (const e of pickups) {
      if (!e.rig && e.pickup.model) e.rig = rigs.acquire(e.pickup.model, { castShadow: false });
      const obj = e.rig?.object;
      if (obj) obj.position.set(e.position.x, e.position.y, e.position.z);
    }
  };

  const off = K.on('unit:death', onDeath);
  return {
    drop,
    step,
    frame,
    list: () => pickups.slice(),
    count: () => pickups.length,
    dispose: () => {
      off();
      for (const e of pickups.slice()) remove(e);
    },
  };
};

/** Kit module `loot`. */
export default {
  id: 'loot',
  needs: ['units'],
  after: ['econ', 'progress'],
  tables: ['economy'],
  install(K, cfg) {
    const api = createLoot(K, cfg || {});
    K.store.register('pickup');
    K.systems.add({
      id: 'loot',
      phase: 'econ',
      run: (k, list, dt) => api.step(dt),
      frame: () => api.frame(),
    });
    return api;
  },
  dispose: (K) => K.loot?.dispose?.(),
};
