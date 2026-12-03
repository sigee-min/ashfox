import { LAYER } from '../../platform/physics.js';
import { vec3 } from '../util/math.js';
import { num, int, obj, opt } from '../schema.js';
import { deathPush } from '../combat/health.js';

/**
 * Kit module `remains` (contract §6.1), siege remains verbatim: corpses (a dynamic ball on
 * CORPSE that the dead unit's rig rides on, tipping over when no death clip played) and
 * debris (dynamic boxes carrying a visual object), each capped (oldest despawned first) and
 * aged out. Beyond `physicalCorpses` live physical corpses a new corpse is non-physical: its
 * rig sinks in place. Corpses carry the `corpse` component (`{ of }`) for the probe.
 *
 * `health.kill` calls `corpse(e, { push, tip })` before `unit:death`; units killed by other
 * paths get their corpse from the `unit:death` listener.
 */

export const REMAINS = Object.freeze({
  corpseLife: 12,
  sink: 2.5,
  debrisLife: 24,
  maxCorpses: 40,
  maxDebris: 64,
  physicalCorpses: 40,
});

export const REMAINS_SCHEMA = obj({
  corpseLife: opt(num()),
  sink: opt(num()),
  debrisLife: opt(num()),
  maxCorpses: opt(int()),
  maxDebris: opt(int()),
  physicalCorpses: opt(int()),
});

const quat = () => ({
  x: 0,
  y: 0,
  z: 0,
  w: 1,
  set(x, y, z, w) {
    this.x = x;
    this.y = y;
    this.z = z;
    this.w = w;
    return this;
  },
});

const SOLID = LAYER.TERRAIN | LAYER.STATIC | LAYER.DEBRIS | LAYER.CORPSE;

export const createRemains = (K, cfg = {}) => {
  const C = { ...REMAINS, ...(cfg || {}) };
  const { game } = K;
  const physics = () => K.svc.physics;
  let debris = [];
  let corpses = [];

  const trim = (list, max) => {
    while (list.length > max) {
      const old = list.shift();
      if (old?.alive) game.despawn(old);
    }
  };

  const syncBody = (e) => {
    const body = e.handle?.body;
    if (!body) return;
    const t = body.translation();
    e.prev.copy(e.position);
    e.position.set(t.x, t.y, t.z);
    if (e.followRotation) {
      const r = body.rotation();
      e.quat.set(r.x, r.y, r.z, r.w);
    }
  };

  const register = (e, list, key, data) => {
    game.spawn(e);
    K.store.add(e, key, data);
    K.store.attach(e);
    list.push(e);
  };

  /** A dynamic box carrying `object` (already added to graphics); siege `spawnDebris`. */
  const spawnDebris = ({ object, position, rotation, half, linvel, angvel, onDispose }) => {
    const e = {
      kind: 'debris',
      tags: new Set(['debris']),
      position: vec3(...position),
      prev: vec3(...position),
      quat: quat(),
      followRotation: true,
      age: 0,
      life: C.debrisLife + K.rng('remains').range(-3, 3),
      handle: null,
      object,
      render(alpha) {
        if (!object) return;
        object.position.lerpVectors(e.prev, e.position, alpha);
        object.quaternion?.set?.(e.quat.x, e.quat.y, e.quat.z, e.quat.w);
        const sink = e.age - (e.life - 2);
        if (sink > 0) object.position.y -= sink * 0.5;
      },
      dispose() {
        physics().remove?.(e.handle);
        e.handle = null;
        onDispose?.();
      },
    };
    if (rotation) e.quat.set(rotation.x, rotation.y, rotation.z, rotation.w);
    e.handle =
      physics().addDynamicBody?.({
        position,
        rotation: rotation || null,
        shape: { type: 'box', half },
        density: 3,
        layer: LAYER.DEBRIS,
        collidesWith: SOLID,
        linvel,
        angvel,
        data: e,
        linearDamping: 0.2,
        angularDamping: 0.4,
      }) ?? null;
    register(e, debris, 'debris', { half });
    trim(debris, C.maxDebris);
    return e;
  };

  const physicalCount = () => corpses.reduce((n, c) => n + (c.alive && c.handle ? 1 : 0), 0);

  /** Siege `spawnCorpse`: the unit's rig rides on a dynamic ball (or sinks in place). */
  const spawnCorpse = (actor, { push = null, tip = false } = {}) => {
    const rig = actor.rig ?? null;
    if (rig) actor.rig = null;
    const r = 0.32;
    const p = actor.position;
    const physical = C.physicalCorpses >= C.maxCorpses || physicalCount() < C.physicalCorpses;
    const e = {
      kind: 'corpse',
      tags: new Set(['corpse']),
      position: vec3(p.x, p.y + r, p.z),
      prev: vec3(p.x, p.y + r, p.z),
      quat: quat(),
      age: 0,
      life: C.corpseLife,
      yaw: actor.yaw,
      tip: tip ? 0 : -1,
      handle: null,
      rig,
      render(alpha, frameDt) {
        if (!rig?.object) return;
        const o = rig.object;
        o.position.lerpVectors(e.prev, e.position, alpha);
        o.position.y -= r;
        if (e.tip >= 0) {
          e.tip = Math.min(1, e.tip + frameDt * 2.4);
          o.rotation.set(-e.tip * Math.PI * 0.48, e.yaw, 0, 'YXZ');
        }
        const s = e.age - (e.life - C.sink);
        if (s > 0) o.position.y -= s * 0.55;
        rig.update(frameDt * (K.timeScale ?? 1));
      },
      dispose() {
        physics().remove?.(e.handle);
        e.handle = null;
        if (rig) {
          if (K.render?.releaseRig) K.render.releaseRig(rig);
          else {
            rig.dispose?.();
            if (rig.object) K.svc.graphics.remove?.(rig.object);
          }
        }
      },
    };
    if (physical) {
      e.handle =
        physics().addDynamicBody?.({
          position: [p.x, p.y + r + 0.02, p.z],
          shape: { type: 'ball', r },
          density: 2,
          layer: LAYER.CORPSE,
          collidesWith: SOLID,
          linvel: push ? [push.x, push.y ?? 0.5, push.z] : null,
          data: e,
          linearDamping: 1.2,
          angularDamping: 2,
          friction: 1,
        }) ?? null;
    }
    register(e, corpses, 'corpse', { of: actor });
    trim(corpses, C.maxCorpses);
    return e;
  };

  const step = (dt) => {
    for (const list of [debris, corpses]) {
      for (const e of list) {
        if (!e.alive) continue;
        syncBody(e);
        e.age += dt;
        if (e.age > e.life) game.despawn(e);
      }
    }
    if (debris.some((e) => !e.alive)) debris = debris.filter((e) => e.alive);
    if (corpses.some((e) => !e.alive)) corpses = corpses.filter((e) => e.alive);
  };

  const frame = (frameDt, alpha) => {
    for (const list of [debris, corpses]) for (const e of list) e.render?.(alpha, frameDt);
  };

  return {
    corpse: spawnCorpse,
    debris: spawnDebris,
    step,
    frame,
    corpses: () => corpses.slice(),
    debrisList: () => debris.slice(),
    config: C,
  };
};

/** Kit module `remains`. Table `remains` (§6.1 config). */
export default {
  id: 'remains',
  needs: ['units'],
  tables: ['remains'],
  schema: { remains: REMAINS_SCHEMA },
  install(K, cfg) {
    const api = createRemains(K, cfg);
    K.systems.add({
      id: 'kit_remains',
      phase: 'remains',
      run: (k, list, dt) => api.step(dt),
      frame: (k, list, frameDt, alpha) => api.frame(frameDt, alpha),
    });
    const off = K.on('unit:death', ({ e, info } = {}) => {
      if (!e || e.corpse) return;
      K.body?.release?.(e);
      const opts = { loop: false, fade: 0.1, restart: true };
      const clip = K.anim?.play?.(e, 'death', opts) ?? null;
      e.corpse = api.corpse(e, { push: info?.push ?? deathPush(e, info ?? {}), tip: !clip });
    });
    api.dispose = off;
    return api;
  },
  dispose: (K) => K.remains?.dispose?.(),
};
