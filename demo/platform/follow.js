import * as THREE from 'three';
import { LAYER } from './physics.js';

/**
 * Third-person follow camera: an over-the-shoulder spring arm around a target entity.
 *
 * - Mouse / right stick (via `input.state.look`) drive yaw and pitch directly, so aim
 *   stays crisp; the pivot follows the target's render position on a critically damped
 *   spring, which hides fixed-step jitter without visible lag.
 * - The arm is collision-checked every frame against TERRAIN | STATIC (shoulder first,
 *   then the boom). It pulls in instantly and eases back out, never clipping walls.
 * - `yaw` is the player's movement basis: with Ashfox's -Z-facing models, the actor yaw
 *   that faces "forward" equals the camera yaw. `basis(x, y)` maps stick intent to world.
 */

const DEG = Math.PI / 180;
const DEFAULTS = {
  shoulder: 0.6,
  height: 1.7,
  distance: 4.2,
  minDistance: 2.5,
  maxDistance: 7,
  pitchMin: -55 * DEG,
  pitchMax: 35 * DEG,
  fov: 60,
  sprintFov: 6,
  sensitivity: 0.0022,
  zoomPerPixel: 0.0045,
  probe: 0.3,
  minArm: 0.45,
  groundClear: 0.5,
  followOmega: 16,
  armOutOmega: 6,
};
const MASK = LAYER.TERRAIN | LAYER.STATIC;

const clamp = (v, a, b) => (v < a ? a : v > b ? b : v);
const damp = (current, target, omega, dt) =>
  current + (target - current) * (1 - Math.exp(-omega * dt));
const wrap = (a) => Math.atan2(Math.sin(a), Math.cos(a));

/** Critically damped spring on a Vector3 (implicit, stable for any dt). */
const createSpring = () => {
  const x = new THREE.Vector3();
  const v = new THREE.Vector3();
  const axis = (k, target, omega, dt) => {
    const f = 1 + 2 * dt * omega;
    const oo = omega * omega;
    const det = 1 / (f + dt * dt * oo);
    const nx = (f * x[k] + dt * v[k] + dt * dt * oo * target[k]) * det;
    v[k] = (v[k] + dt * oo * (target[k] - x[k])) * det;
    x[k] = nx;
  };
  return {
    x,
    v,
    step(target, omega, dt) {
      axis('x', target, omega, dt);
      axis('y', target, omega, dt);
      axis('z', target, omega, dt);
    },
    snap(target) {
      x.copy(target);
      v.set(0, 0, 0);
    },
  };
};

/** Render-space position of an entity: rig object first (it is interpolated), then data. */
const targetPosition = (e, out) => {
  if (!e) return null;
  const rp = e.renderPosition;
  if (rp && typeof rp.x === 'number') return out.copy(rp);
  const obj = e.object ?? e.rig?.object ?? e.mesh;
  if (obj?.position) return out.copy(obj.position);
  const p = e.position ?? e.pos;
  if (p && typeof p.x === 'number') return out.set(p.x, p.y ?? 0, p.z ?? 0);
  if (p && typeof p[0] === 'number') return out.set(p[0], p[1] ?? 0, p[2] ?? 0);
  const t = e.body?.translation?.();
  return t ? out.set(t.x, t.y, t.z) : null;
};

// Smooth pseudo-noise from incommensurate sines: deterministic and allocation-free.
const wobble = (t, seed) =>
  Math.sin(t * 17.3 + seed) * 0.5 +
  Math.sin(t * 29.1 + seed * 2.3) * 0.3 +
  Math.sin(t * 7.7 + seed * 4.1) * 0.2;

export const createFollowCamera = ({
  camera = null,
  physics = null,
  sampleHeight = null,
  reducedMotion = false,
  invertY = false,
  ...options
} = {}) => {
  const cfg = { ...DEFAULTS, ...options };
  const cam = camera || new THREE.PerspectiveCamera(cfg.fov, 1, 0.1, 3000);
  cam.fov = cfg.fov;
  cam.updateProjectionMatrix();

  const pivot = createSpring();
  const tmpTarget = new THREE.Vector3();
  const head = new THREE.Vector3();
  const want = new THREE.Vector3();
  const fwd = new THREE.Vector3();
  const right = new THREE.Vector3();
  const eye = new THREE.Vector3();
  const look = new THREE.Vector3();

  let target = null;
  let yaw = 0;
  let pitch = -12 * DEG;
  let distance = cfg.distance;
  let distanceGoal = cfg.distance;
  let arm = cfg.distance;
  let shoulderLen = cfg.shoulder;
  let side = 1;
  let fov = cfg.fov;
  let trauma = 0;
  let clock = 0;
  let needsSnap = true;
  let enabled = true;
  let sensitivity = cfg.sensitivity;

  const ray = (from, to, maxExtra = 0) => {
    if (!physics?.raycast) return null;
    const dir = [to.x - from.x, to.y - from.y, to.z - from.z];
    const len = Math.hypot(dir[0], dir[1], dir[2]);
    if (!(len > 1e-4)) return null;
    return physics.raycast([from.x, from.y, from.z], dir, len + maxExtra, { mask: MASK });
  };

  const groundAt = (x, z) => {
    const h = typeof sampleHeight === 'function' ? sampleHeight(x, z) : null;
    if (Number.isFinite(h)) return h;
    const g = physics?.groundHeight?.(x, z);
    return Number.isFinite(g) ? g : null;
  };

  const computeBasis = () => {
    const cp = Math.cos(pitch);
    fwd.set(-Math.sin(yaw) * cp, Math.sin(pitch), -Math.cos(yaw) * cp);
    right.set(Math.cos(yaw), 0, -Math.sin(yaw));
  };

  const readLook = (input, dt) => {
    const st = input?.state;
    if (!st) return;
    const dx = Number(st.look?.dx) || 0;
    const dy = Number(st.look?.dy) || 0;
    yaw = wrap(yaw - dx * sensitivity);
    pitch = clamp(pitch - (invertY ? -dy : dy) * sensitivity, cfg.pitchMin, cfg.pitchMax);
    if (st.zoom) {
      distanceGoal = clamp(
        distanceGoal + st.zoom * cfg.zoomPerPixel,
        cfg.minDistance,
        cfg.maxDistance,
      );
    }
    distance = damp(distance, distanceGoal, 10, dt);
    const moving = Math.hypot(st.move?.x || 0, st.move?.y || 0) > 0.2;
    const fovGoal = cfg.fov + (st.sprint && moving && !reducedMotion ? cfg.sprintFov : 0);
    fov = damp(fov, fovGoal, 5, dt);
  };

  /** Shoulder: slide the pivot sideways from the head, shortening it near walls. */
  const solveShoulder = (dt) => {
    want.copy(head).addScaledVector(right, cfg.shoulder * side);
    const hit = ray(head, want, cfg.probe);
    const goal = hit ? Math.max(0, hit.dist - cfg.probe) : cfg.shoulder;
    shoulderLen = goal < shoulderLen ? goal : damp(shoulderLen, goal, cfg.armOutOmega, dt);
    return want.copy(head).addScaledVector(right, shoulderLen * side);
  };

  /** Boom: pull the camera toward the pivot when terrain or a structure is in the way. */
  const solveArm = (from, dt) => {
    eye.copy(from).addScaledVector(fwd, -distance);
    const hit = ray(from, eye, cfg.probe);
    const goal = hit ? Math.max(cfg.minArm, hit.dist - cfg.probe) : distance;
    arm = goal < arm ? goal : damp(arm, goal, cfg.armOutOmega, dt);
    arm = Math.min(arm, distance);
    eye.copy(from).addScaledVector(fwd, -arm);
    const g = groundAt(eye.x, eye.z);
    if (g !== null && eye.y < g + cfg.groundClear) eye.y = g + cfg.groundClear;
    return eye;
  };

  const applyShake = (dt) => {
    trauma = Math.max(0, trauma - dt * 1.6);
    if (trauma <= 0) return;
    const k = trauma * trauma * (reducedMotion ? 0.3 : 1);
    const t = clock;
    cam.rotateY(wobble(t, 1.3) * 0.035 * k);
    cam.rotateX(wobble(t, 4.7) * 0.03 * k);
    cam.rotateZ(wobble(t, 8.1) * 0.025 * k);
  };

  const update = (frameDt, input = null) => {
    const dt = clamp(Number(frameDt) || 0, 0, 0.1);
    clock += dt;
    if (enabled) readLook(input, dt);
    computeBasis();
    if (target && targetPosition(target, tmpTarget)) {
      tmpTarget.y += cfg.height;
      if (needsSnap) {
        pivot.snap(tmpTarget);
        needsSnap = false;
        arm = distance;
      } else {
        pivot.step(tmpTarget, cfg.followOmega, dt);
      }
    }
    head.copy(pivot.x);
    const from = solveShoulder(dt);
    const at = solveArm(from, dt);
    cam.position.copy(at);
    look.copy(at).add(fwd);
    cam.up.set(0, 1, 0);
    cam.lookAt(look);
    applyShake(dt);
    if (Math.abs(cam.fov - fov) > 1e-3) {
      cam.fov = fov;
      cam.updateProjectionMatrix();
    }
    return cam;
  };

  return {
    camera: cam,
    get yaw() {
      return yaw;
    },
    get pitch() {
      return pitch;
    },
    get target() {
      return target;
    },
    get enabled() {
      return enabled;
    },
    setEnabled(on) {
      enabled = Boolean(on);
    },
    setTarget(entity, { snap = true, yaw: startYaw } = {}) {
      target = entity || null;
      if (snap) needsSnap = true;
      if (Number.isFinite(startYaw)) yaw = wrap(startYaw);
      else if (snap && Number.isFinite(entity?.yaw)) yaw = wrap(entity.yaw);
    },
    setYaw(value) {
      if (Number.isFinite(value)) yaw = wrap(value);
    },
    setPitch(value) {
      if (Number.isFinite(value)) pitch = clamp(value, cfg.pitchMin, cfg.pitchMax);
    },
    setSensitivity(value) {
      if (Number.isFinite(value) && value > 0) sensitivity = value;
    },
    /** Swap the over-the-shoulder side (1 right, -1 left). */
    setShoulder(s) {
      side = s < 0 ? -1 : 1;
    },
    /** World-space move direction {x, z} for camera-relative intent (x right, y forward). */
    basis(mx = 0, my = 0) {
      const sy = Math.sin(yaw);
      const cy = Math.cos(yaw);
      return { x: cy * mx - sy * my, z: -sy * mx - cy * my };
    },
    /** Flat forward vector of the camera. */
    forward() {
      return { x: -Math.sin(yaw), z: -Math.cos(yaw) };
    },
    /** Screen-centre aim ray against terrain/structures. Falls back to `maxDist` ahead. */
    aim({ maxDist = 90, mask = MASK } = {}) {
      const origin = [cam.position.x, cam.position.y, cam.position.z];
      const d = new THREE.Vector3();
      cam.getWorldDirection(d);
      const dir = [d.x, d.y, d.z];
      const hit = physics?.raycast?.(origin, dir, maxDist, { mask }) || null;
      const point = hit
        ? hit.point
        : [
            origin[0] + dir[0] * maxDist,
            origin[1] + dir[1] * maxDist,
            origin[2] + dir[2] * maxDist,
          ];
      return { origin, dir, point, hit };
    },
    /** Add camera trauma (0..1); shake intensity is trauma squared and decays over ~0.6 s. */
    shake(amount = 0.3) {
      trauma = clamp(trauma + Math.max(0, Number(amount) || 0), 0, 1);
    },
    snap() {
      needsSnap = true;
    },
    update,
    resize(w, h) {
      if (w > 0 && h > 0) {
        cam.aspect = w / h;
        cam.updateProjectionMatrix();
      }
    },
    getState() {
      return {
        yaw,
        pitch,
        distance: distanceGoal,
        arm,
        fov,
        trauma,
        target: target?.id ?? null,
      };
    },
    dispose() {
      target = null;
    },
  };
};
