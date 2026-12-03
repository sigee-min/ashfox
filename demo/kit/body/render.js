import * as THREE from 'three';
import { faceYaw } from '../../platform/actors.js';

/**
 * Kit module `render` (contract §6.1), frame side only (never read by the sim): binds a
 * pooled rig to each unit (`graphics.rigs.acquire`), interpolates `prev → position` by the
 * frame alpha, turns the visual yaw at a capped rate (snaps when `e.snapYaw`; siege actor
 * render verbatim), and applies camera-distance LOD:
 * - mixer every frame within 20 m, every 2nd within 45 m, every 4th beyond;
 * - `lod: 'crowd'` units beyond 90 m (10 m hysteresis) hide the rig and use the instanced
 *   crowd proxy;
 * - off-frustum rigs skip the mixer; shadows only within 30 m.
 * Headless (null graphics) `acquire` returns null and units have no rig.
 */

export const RENDER = Object.freeze({
  full: 20,
  half: 45,
  quarter: 90,
  crowd: 90,
  hysteresis: 10,
  shadow: 30,
  crowdCap: 256,
});

const tmp = new THREE.Vector3();

export const createRender = (K, cfg = {}) => {
  const C = { ...RENDER, ...cfg };
  const g = () => K.svc.graphics;
  const frustum = new THREE.Frustum();
  const proj = new THREE.Matrix4();
  const proxies = new Map();

  const proxyOf = (model) => {
    if (!proxies.has(model)) proxies.set(model, g().crowd?.(model, C.crowdCap) ?? null);
    return proxies.get(model);
  };

  const releaseRig = (rig) => {
    if (!rig) return;
    if (rig.pooled) g().rigs?.release?.(rig);
    else {
      rig.dispose?.();
      if (rig.object) g().remove?.(rig.object);
    }
  };

  const freeSlot = (e) => {
    const r = e.render;
    if (r && r.slot >= 0) {
      const proxy = proxyOf(e.unit?.model);
      proxy?.hide?.(r.slot);
      proxy?.free?.(r.slot);
      r.slot = -1;
    }
  };

  /** Releases the unit's rig (unless a corpse took it) and its crowd slot. */
  const release = (e) => {
    freeSlot(e);
    if (e.rig) {
      releaseRig(e.rig);
      e.rig = null;
    }
  };

  const bind = (e) => {
    const model = e.unit?.model ?? e.model;
    let rig = e.rig ?? null;
    if (!rig && model) rig = g().rigs?.acquire?.(model, { castShadow: true }) ?? null;
    const data = { slot: -1, far: false, shadow: true, frames: 0, acc: 0 };
    K.store.add(e, 'render', data);
    if (!rig) return null;
    const o = rig.object;
    o.position.set(e.position.x, e.position.y, e.position.z);
    o.rotation.y = e.yaw ?? 0;
    const s = e.unit?.spec?.scale;
    if (s && s !== 1) o.scale.setScalar(s);
    e.rig = rig;
    const prev = e.dispose;
    e.dispose = () => {
      prev?.call(e);
      if (!e.corpse) release(e);
    };
    return rig;
  };

  const camera = () => K.svc.camera ?? null;

  const frameUpdate = (list, frameDt, alpha) => {
    const cam = camera();
    if (cam?.projectionMatrix && cam.matrixWorldInverse) {
      proj.multiplyMatrices(cam.projectionMatrix, cam.matrixWorldInverse);
      frustum.setFromProjectionMatrix(proj);
    }
    const ts = K.timeScale ?? 1;
    for (const e of list) {
      const rig = e.rig;
      const r = e.render;
      if (!rig || !r) continue;
      const o = rig.object;
      const cp = cam?.position;
      const dist = cp
        ? Math.hypot(e.position.x - cp.x, e.position.y - cp.y, e.position.z - cp.z)
        : 0;
      if (e.unit?.spec?.lod === 'crowd') {
        r.far = r.far ? dist > C.crowd - C.hysteresis : dist > C.crowd;
        const proxy = r.far ? proxyOf(e.unit.model) : null;
        if (proxy && proxy.alloc) {
          if (r.slot < 0) r.slot = proxy.alloc();
          if (r.slot >= 0) {
            o.visible = false;
            proxy.set(
              r.slot,
              e.position.x,
              e.position.y,
              e.position.z,
              e.yaw,
              e.unit.spec.scale ?? 1,
            );
            continue;
          }
        } else if (r.slot >= 0) freeSlot(e);
        o.visible = true;
      }
      o.position.lerpVectors(e.prev, e.position, alpha);
      // Dodges and lock-on swings snap the body; everything else turns at a capped rate.
      o.rotation.y = e.snapYaw ? e.yaw : faceYaw(o.rotation.y, e.yaw, Math.max(0.05, frameDt * 18));
      e.snapYaw = false;
      if (cp) {
        const shadow = dist <= C.shadow;
        if (shadow !== r.shadow) {
          r.shadow = shadow;
          g().setShadow?.(o, shadow);
        }
        if (dist > 6 && cam.projectionMatrix) {
          tmp.set(e.position.x, e.position.y + 1, e.position.z);
          if (!frustum.containsPoint(tmp)) continue;
        }
      }
      const every = dist <= C.full ? 1 : dist <= C.half ? 2 : 4;
      r.acc += frameDt * ts;
      r.frames += 1;
      if (r.frames % every !== 0) continue;
      rig.update(r.acc);
      r.acc = 0;
    }
  };

  return { bind, release, releaseRig, frame: frameUpdate, proxies: () => proxies };
};

/** Kit module `render`: binds rigs on `unit:spawn`; frame system at the `render` phase. */
export default {
  id: 'render',
  needs: ['units'],
  install(K) {
    const api = createRender(K, {});
    for (const [model, n] of Object.entries(K.spec?.perf?.prewarm ?? {}))
      K.svc.graphics.rigs?.prewarm?.(model, n);
    const off = K.on('unit:spawn', ({ e } = {}) => e && api.bind(e));
    K.systems.add({
      id: 'kit_render',
      phase: 'render',
      frame: (k, list, frameDt, alpha) => api.frame(k.store.with('render'), frameDt, alpha),
    });
    api.dispose = off;
    return api;
  },
  dispose: (K) => K.render?.dispose?.(),
};
