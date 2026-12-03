import * as THREE from 'three';
import { LAYER } from '../../../platform/physics.js';
import { TUNE } from './tune.js';

/**
 * Physical leftovers: wall stakes and toppled ladders (dynamic boxes) and corpses (dynamic
 * balls the rig rides on). Blasts knock both around. Each kind is capped; the oldest goes.
 */

const trim = (S, list, max) => {
  while (list.length > max) {
    const old = list.shift();
    if (old?.alive) S.game.despawn(old);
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

const remainsSystem = (S) => ({
  name: 'siege_remains',
  order: 120,
  fixedUpdate(game, dt) {
    for (const list of [S.debris, S.corpses]) {
      for (const e of list) {
        if (!e.alive) continue;
        syncBody(e);
        e.age += dt;
        if (e.age > e.life) game.despawn(e);
      }
    }
    if (S.debris.some((e) => !e.alive)) S.debris = S.debris.filter((e) => e.alive);
    if (S.corpses.some((e) => !e.alive)) S.corpses = S.corpses.filter((e) => e.alive);
  },
  frameUpdate(game, frameDt, alpha) {
    for (const list of [S.debris, S.corpses]) {
      for (const e of list) e.render?.(alpha, frameDt);
    }
  },
});

export const installRemains = (S) => {
  S.debris = [];
  S.corpses = [];
  S.game.addSystem(remainsSystem(S));
};

/**
 * A dynamic box carrying `object` (already added to graphics). `onDispose` cleans the
 * visual. Returns the debris entity.
 */
export const spawnDebris = (S, { object, position, rotation, half, linvel, angvel, onDispose }) => {
  const { maxDebris, debrisLife } = TUNE.remains;
  const e = {
    kind: 'debris',
    tags: new Set(['debris']),
    position: new THREE.Vector3(...position),
    prev: new THREE.Vector3(...position),
    quat: new THREE.Quaternion(),
    followRotation: true,
    age: 0,
    life: debrisLife + S.rng.range(-3, 3),
    handle: null,
    render(alpha) {
      object.position.lerpVectors(e.prev, e.position, alpha);
      object.quaternion.copy(e.quat);
      const sink = e.age - (e.life - 2);
      if (sink > 0) object.position.y -= sink * 0.5;
    },
    dispose() {
      S.physics.remove(e.handle);
      e.handle = null;
      onDispose?.();
    },
  };
  if (rotation) e.quat.set(rotation.x, rotation.y, rotation.z, rotation.w);
  e.handle = S.physics.addDynamicBody({
    position,
    rotation: rotation || null,
    shape: { type: 'box', half },
    density: 3,
    layer: LAYER.DEBRIS,
    collidesWith: LAYER.TERRAIN | LAYER.STATIC | LAYER.DEBRIS | LAYER.CORPSE,
    linvel,
    angvel,
    data: e,
    linearDamping: 0.2,
    angularDamping: 0.4,
  });
  S.game.spawn(e);
  S.debris.push(e);
  trim(S, S.debris, maxDebris);
  return e;
};

/**
 * Turns a dead actor's rig into a corpse: a dynamic ball on CORPSE that blasts can throw,
 * with the rig riding on it. Rigs without a death clip tip over instead.
 */
export const spawnCorpse = (S, actor, { push = null, tip = false } = {}) => {
  const { maxCorpses, corpseLife, sink } = TUNE.remains;
  const rig = actor.rig;
  const r = 0.32;
  const p = actor.position;
  const e = {
    kind: 'corpse',
    tags: new Set(['corpse']),
    position: new THREE.Vector3(p.x, p.y + r, p.z),
    prev: new THREE.Vector3(p.x, p.y + r, p.z),
    quat: new THREE.Quaternion(),
    age: 0,
    life: corpseLife,
    yaw: actor.yaw,
    tip: tip ? 0 : -1,
    handle: null,
    render(alpha, frameDt) {
      if (!rig?.object) return;
      const o = rig.object;
      o.position.lerpVectors(e.prev, e.position, alpha);
      o.position.y -= r;
      if (e.tip >= 0) {
        e.tip = Math.min(1, e.tip + frameDt * 2.4);
        o.rotation.set(-e.tip * Math.PI * 0.48, e.yaw, 0, 'YXZ');
      }
      const s = e.age - (e.life - sink);
      if (s > 0) o.position.y -= s * 0.55;
      rig.update(frameDt * (S.timeScale ?? 1));
    },
    dispose() {
      S.physics.remove(e.handle);
      e.handle = null;
      rig?.dispose?.();
      if (rig?.object) S.graphics.remove(rig.object);
    },
  };
  e.handle = S.physics.addDynamicBody({
    position: [p.x, p.y + r + 0.02, p.z],
    shape: { type: 'ball', r },
    density: 2,
    layer: LAYER.CORPSE,
    collidesWith: LAYER.TERRAIN | LAYER.STATIC | LAYER.DEBRIS | LAYER.CORPSE,
    linvel: push ? [push.x, push.y ?? 0.5, push.z] : null,
    data: e,
    linearDamping: 1.2,
    angularDamping: 2,
    friction: 1,
  });
  S.game.spawn(e);
  S.corpses.push(e);
  trim(S, S.corpses, maxCorpses);
  return e;
};
