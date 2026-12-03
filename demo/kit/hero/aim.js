import { LAYER } from '../../platform/physics.js';

/**
 * Hero input and aim helpers (siege `player.js` verbatim, with the services on `K.svc`):
 * camera-relative move direction, the per-frame edge latch and the ability aim point.
 */

/** Camera-relative move direction from the `move` axis: `{ x, z, mag }`. */
export const readMove = (K) => {
  const m = K.svc.input?.state?.move;
  let x = Number(m?.x) || 0;
  let y = Number(m?.y) || 0;
  const n = Math.hypot(x, y);
  if (n > 1) {
    x /= n;
    y /= n;
  }
  if (n < 0.12) return { x: 0, z: 0, mag: 0 };
  // Camera basis: follow.yaw is the camera heading; forward is -Z rotated by yaw.
  const yaw = Number(K.svc.follow?.yaw) || 0;
  const fx = -Math.sin(yaw);
  const fz = -Math.cos(yaw);
  const rx = Math.cos(yaw);
  const rz = -Math.sin(yaw);
  const wx = rx * x + fx * y;
  const wz = rz * x + fz * y;
  return { x: wx, z: wz, mag: Math.min(1, Math.hypot(x, y)) };
};

/**
 * Edge latch: an action fires at most once per rendered frame (several fixed steps in one
 * frame never double-fire). `press(action)` queues a scripted edge (bots, tests).
 */
export const createLatch = (K) => {
  const used = new Set();
  const queued = new Set();
  return {
    edge: (name) => {
      if (used.has(name)) return false;
      const hit = queued.delete(name) || Boolean(K.svc.input?.pressed?.(name));
      if (hit) used.add(name);
      return hit;
    },
    held: (name) => Boolean(K.svc.input?.state?.[name]),
    press: (name) => {
      queued.add(name);
    },
    clear: () => used.clear(),
    used,
  };
};

/** Ground height at `(x, z)` (physics, else the layout base, else `fallback`). */
export const groundY = (K, x, z, fallback) => {
  const h = K.svc.physics?.groundHeight?.(x, z);
  if (Number.isFinite(h)) return h;
  if (K.svc.sampleHeight) {
    const s = K.svc.sampleHeight(x, z);
    if (Number.isFinite(s)) return s;
  }
  return fallback;
};

/** Aim point: the camera centre ray onto the ground, else `fallback` metres ahead. */
export const aimPoint = (K, p, fallback = 9) => {
  const cam = K.svc.camera;
  const physics = K.svc.physics;
  if (cam?.isCamera && cam.getWorldDirection && physics?.raycast) {
    const o = cam.getWorldPosition(cam.position.clone());
    const d = cam.getWorldDirection(cam.position.clone());
    const hit = physics.raycast([o.x, o.y, o.z], [d.x, d.y, d.z], 160, {
      mask: LAYER.TERRAIN | LAYER.STATIC,
    });
    if (hit) return { x: hit.point[0], y: hit.point[1], z: hit.point[2] };
  }
  const x = p.position.x - Math.sin(p.yaw) * fallback;
  const z = p.position.z - Math.cos(p.yaw) * fallback;
  return { x, y: groundY(K, x, z, p.position.y), z };
};
