import * as THREE from 'three';
import { FLY_MOVEMENT_CODES } from '../../../apps/site/src/studio/state.js';

const MIN_SPEED = 0.2;
const MAX_SPEED = 8.0;
const WHEEL_FACTOR = 1.15;
const MAX_PITCH = THREE.MathUtils.degToRad(88);
const MOUSE_SENSITIVITY = 0.0024;
const DRAG_SENSITIVITY = 0.0042;
const LOOK_SMOOTH_K = 18;
const MOVE_SMOOTH_K = 12;
const HUD_SELECTOR = '[data-hud-3d], [data-motion-bar], [data-spectator-hud], .afx-hud';

const yawPitchFromDirection = (dir) => ({
  yaw: Math.atan2(-dir.x, -dir.z),
  pitch: Math.asin(THREE.MathUtils.clamp(dir.y, -0.999, 0.999)),
});

const applyYawPitch = (camera, yaw, pitch) => {
  camera.rotation.order = 'YXZ';
  camera.rotation.set(pitch, yaw, 0, 'YXZ');
};

const hasMovement = (keys, direction) =>
  FLY_MOVEMENT_CODES[direction].some((code) => keys.has(code));

const computeMoveVector = (keys, forward, right, worldUp, out) => {
  out.set(0, 0, 0);
  if (hasMovement(keys, 'forward')) out.add(forward);
  if (hasMovement(keys, 'backward')) out.sub(forward);
  if (hasMovement(keys, 'right')) out.add(right);
  if (hasMovement(keys, 'left')) out.sub(right);
  if (hasMovement(keys, 'up')) out.add(worldUp);
  if (hasMovement(keys, 'down')) out.sub(worldUp);
  if (out.lengthSq() > 1e-6) out.normalize();
  return out;
};

const stepSpectatorFrame = (s, dt) => {
  if (!s.attached || s.disposed) return false;
  const clampedDt = THREE.MathUtils.clamp(dt || 0, 0.001, 0.1);
  const instant = Boolean(s.reducedQuery?.matches);
  const lookAlpha = instant ? 1 : 1 - Math.exp(-LOOK_SMOOTH_K * clampedDt);
  const moveAlpha = instant ? 1 : 1 - Math.exp(-MOVE_SMOOTH_K * clampedDt);

  const yawDiff = s.targetYaw - s.yaw;
  const pitchDiff = s.targetPitch - s.pitch;
  const lookMoved = Math.abs(yawDiff) > 1e-5 || Math.abs(pitchDiff) > 1e-5;
  s.yaw += yawDiff * lookAlpha;
  s.pitch += pitchDiff * lookAlpha;
  applyYawPitch(s.camera, s.yaw, s.pitch);

  s.camera.getWorldDirection(s.forward).normalize();
  s.right.crossVectors(s.forward, s.worldUp);
  if (s.right.lengthSq() < 1e-6) s.right.set(Math.cos(s.yaw), 0, -Math.sin(s.yaw));
  else s.right.normalize();

  computeMoveVector(s.keys, s.forward, s.right, s.worldUp, s.move);
  const velocity = s.baseSpeed * s.speedMultiplier * clampedDt;
  if (s.move.lengthSq() > 0) {
    s.targetPos.addScaledVector(s.move, velocity);
    s.targetPos.y = Math.max(s.minFloorY, s.targetPos.y);
  }
  if (s.camera.position.distanceToSquared(s.targetPos) > 1e-7) {
    s.camera.position.lerp(s.targetPos, moveAlpha);
    return true;
  }
  s.camera.position.copy(s.targetPos);
  return lookMoved || s.keys.size > 0;
};

const applyLookDelta = (s, dx, dy, sensitivity) => {
  s.targetYaw -= dx * sensitivity;
  s.targetPitch = THREE.MathUtils.clamp(s.targetPitch - dy * sensitivity, -MAX_PITCH, MAX_PITCH);
  s.onWake?.();
};

// Terminal pointer-lock events are document-wide, so even replacing the viewer
// host must not start another request until the previous owner has settled.
const pointerLockRequests = new WeakMap();
const updateLocked = (s, next, notify) => {
  if (next === s.locked) return;
  s.locked = next;
  if (!next) s.dragging = false;
  notify();
};

const createPointerLockInput = (s, notify) => {
  const doc = s.host.ownerDocument;
  const request = { phase: 'pending' };
  let listening = false;
  const ownPhase = () => (pointerLockRequests.get(doc) === request ? request.phase : null);
  const clearRequest = () => {
    if (ownPhase()) pointerLockRequests.delete(doc);
  };
  const syncListeners = () => {
    const shouldListen = s.attached || ownPhase() !== null;
    if (shouldListen === listening) return;
    listening = shouldListen;
    const fn = listening ? 'addEventListener' : 'removeEventListener';
    doc[fn]('pointerlockchange', onPointerLockChange);
    doc[fn]('pointerlockerror', onPointerLockError);
  };
  const release = () => {
    const pending = pointerLockRequests.get(doc);
    if (pending && (pending !== request || pending.phase === 'releasing')) return;
    request.phase = 'releasing';
    pointerLockRequests.set(doc, request);
    doc.exitPointerLock?.();
  };
  const onPointerLockChange = () => {
    const owned = doc.pointerLockElement === s.host;
    const phase = ownPhase();
    if (owned && phase === 'pending') clearRequest();
    if (owned && phase === 'retired') release();
    if (!owned && phase === 'releasing') clearRequest();
    const pending = pointerLockRequests.get(doc);
    const current = !pending || pending.phase === 'pending';
    updateLocked(s, s.attached && doc.pointerLockElement === s.host && current, notify);
    syncListeners();
  };
  const onPointerLockError = () => {
    if (ownPhase() !== 'releasing') clearRequest();
    syncListeners();
  };
  const requestLock = () => {
    if (pointerLockRequests.has(doc) || doc.pointerLockElement) return;
    if (!s.host.requestPointerLock) return;
    request.phase = 'pending';
    pointerLockRequests.set(doc, request);
    try {
      // Both Promise and void APIs report the terminal result in document events.
      s.host.requestPointerLock()?.catch(() => {});
    } catch {
      onPointerLockError();
    }
  };
  const retire = () => {
    if (ownPhase() === 'pending') request.phase = 'retired';
    if (doc.pointerLockElement === s.host) release();
    syncListeners();
  };
  return { requestLock, syncListeners, retire };
};

const createInputHandlers = (s, setSpeedMultiplier, lock) => {
  const onCanvasClick = (event) => {
    if (!s.attached || s.disposed || event.target.closest?.(HUD_SELECTOR)) return;
    lock.requestLock();
  };
  const onPointerDown = (event) => {
    if (!s.attached || s.disposed || event.button !== 0 || s.locked) return;
    if (event.target.closest?.(HUD_SELECTOR)) return;
    s.dragging = true;
    s.lastX = event.clientX;
    s.lastY = event.clientY;
  };
  const onPointerMove = (event) => {
    if (!s.attached || s.disposed) return;
    if (s.locked)
      return applyLookDelta(s, event.movementX || 0, event.movementY || 0, MOUSE_SENSITIVITY);
    if (!s.dragging) return;
    const dx = event.clientX - s.lastX;
    const dy = event.clientY - s.lastY;
    s.lastX = event.clientX;
    s.lastY = event.clientY;
    applyLookDelta(s, dx, dy, DRAG_SENSITIVITY);
  };
  const onPointerUp = () => {
    s.dragging = false;
  };
  const clearKeys = () => s.keys.clear();
  const onBlur = () => {
    clearKeys();
    s.dragging = false;
  };
  const onWheel = (event) => {
    if (!s.attached || s.disposed) return;
    event.preventDefault();
    const delta = Math.sign(event.deltaY);
    if (delta !== 0)
      setSpeedMultiplier(s.speedMultiplier * (delta < 0 ? WHEEL_FACTOR : 1 / WHEEL_FACTOR));
  };
  return {
    onCanvasClick,
    onPointerDown,
    onPointerMove,
    onPointerUp,
    onBlur,
    clearKeys,
    onWheel,
  };
};

const toggleListeners = (s, h, bind) => {
  const fn = bind ? 'addEventListener' : 'removeEventListener';
  s.host[fn]('click', h.onCanvasClick);
  s.host[fn]('pointerdown', h.onPointerDown);
  if (bind) s.host.addEventListener('wheel', h.onWheel, { passive: false });
  else s.host.removeEventListener('wheel', h.onWheel);
  window[fn]('pointermove', h.onPointerMove);
  window[fn]('pointerup', h.onPointerUp);
  window[fn]('blur', h.onBlur);
  document[fn]('focusin', h.clearKeys);
  document[fn]('visibilitychange', h.onBlur);
};

/** Minecraft Spectator-style free-fly CameraController strategy (`Orbit | Fly`). */
export const createSpectatorCameraController = ({
  camera,
  host,
  reducedQuery,
  onWake,
  onStateChange,
}) => {
  const s = {
    camera,
    host,
    reducedQuery,
    onWake,
    keys: new Set(),
    homePos: new THREE.Vector3(0, 48, 96),
    homeTarget: new THREE.Vector3(0, 12, 0),
    targetPos: new THREE.Vector3(),
    forward: new THREE.Vector3(),
    right: new THREE.Vector3(),
    move: new THREE.Vector3(),
    dir: new THREE.Vector3(),
    worldUp: new THREE.Vector3(0, 1, 0),
    attached: false,
    disposed: false,
    dragging: false,
    lastX: 0,
    lastY: 0,
    locked: false,
    speedMultiplier: 1.0,
    baseSpeed: 24,
    minFloorY: -60,
    yaw: 0,
    pitch: -0.25,
    targetYaw: 0,
    targetPitch: -0.25,
  };
  const getState = () => ({
    mode: 'fly',
    speedMultiplier: s.speedMultiplier,
    locked: s.locked,
    yaw: s.yaw,
    pitch: s.pitch,
    position: camera.position.toArray(),
  });
  const notify = () => onStateChange?.(getState());
  const syncFromCamera = () => {
    camera.getWorldDirection(s.dir);
    const derived = yawPitchFromDirection(s.dir);
    s.yaw = s.targetYaw = derived.yaw;
    s.pitch = s.targetPitch = derived.pitch;
    s.targetPos.copy(camera.position);
    applyYawPitch(camera, s.yaw, s.pitch);
  };
  const setSpeedMultiplier = (next) => {
    const clamped = Math.round(THREE.MathUtils.clamp(next, MIN_SPEED, MAX_SPEED) * 100) / 100;
    if (clamped === s.speedMultiplier) return clamped;
    s.speedMultiplier = clamped;
    notify();
    return clamped;
  };
  const reset = () => {
    camera.position.copy(s.homePos);
    s.targetPos.copy(s.homePos);
    s.dir.copy(s.homeTarget).sub(s.homePos).normalize();
    const derived = yawPitchFromDirection(s.dir);
    s.yaw = s.targetYaw = derived.yaw;
    s.pitch = s.targetPitch = THREE.MathUtils.clamp(derived.pitch, -MAX_PITCH, MAX_PITCH);
    applyYawPitch(camera, s.yaw, s.pitch);
    notify();
    onWake?.();
  };
  const lock = createPointerLockInput(s, notify);
  const handlers = createInputHandlers(s, setSpeedMultiplier, lock);
  const attach = () => {
    if (s.attached || s.disposed) return;
    s.attached = true;
    syncFromCamera();
    toggleListeners(s, handlers, true);
    lock.syncListeners();
    notify();
  };
  const detach = () => {
    if (!s.attached) return;
    s.attached = false;
    s.keys.clear();
    s.dragging = false;
    s.locked = false;
    toggleListeners(s, handlers, false);
    lock.retire();
    notify();
  };
  return {
    mode: 'fly',
    attach,
    detach,
    pressKey: (code) => {
      s.keys.add(code);
      s.onWake?.();
    },
    releaseKey: (code) => s.keys.delete(code),
    update: (dt) => stepSpectatorFrame(s, dt),
    reset,
    resize: (w, h) => {
      if (!w || !h) return;
      camera.aspect = w / h;
      camera.updateProjectionMatrix();
    },
    getState,
    dispose: () => {
      if (s.disposed) return;
      detach();
      s.disposed = true;
    },
    syncFromCamera,
    setBoundsContext: (radius, floorY) => {
      s.baseSpeed = THREE.MathUtils.clamp(radius * 0.34, 4, 52);
      s.minFloorY = Number.isFinite(floorY) ? floorY - 32 : -60;
    },
    setHomePose: (pos, target) => {
      s.homePos.copy(pos);
      s.homeTarget.copy(target);
    },
    setSpeedMultiplier,
    getSpeedMultiplier: () => s.speedMultiplier,
    isLocked: () => s.locked,
  };
};
