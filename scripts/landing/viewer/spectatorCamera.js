import * as THREE from 'three';

const MIN_SPEED = 0.2;
const MAX_SPEED = 8.0;
const WHEEL_FACTOR = 1.15;
const MAX_PITCH = THREE.MathUtils.degToRad(88);
const MOUSE_SENSITIVITY = 0.0024;
const DRAG_SENSITIVITY = 0.0042;
const LOOK_SMOOTH_K = 18;
const MOVE_SMOOTH_K = 12;
const PREVENT_KEYS = new Set(['Space', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight']);
const HUD_SELECTOR =
  '[data-hud-3d], [data-motion-bar], [data-spectator-hud], [data-game-bar], .afx-hud';

const clamp = (value, min, max) => Math.min(max, Math.max(min, value));

const isEditableTarget = (target) => {
  if (!target || typeof target.closest !== 'function') return false;
  if (target.isContentEditable) return true;
  return Boolean(target.closest('input, textarea, select, [contenteditable]'));
};

const yawPitchFromDirection = (dir) => ({
  yaw: Math.atan2(-dir.x, -dir.z),
  pitch: Math.asin(clamp(dir.y, -0.999, 0.999)),
});

const applyYawPitch = (camera, yaw, pitch) => {
  camera.rotation.order = 'YXZ';
  camera.rotation.set(pitch, yaw, 0, 'YXZ');
};

const computeMoveVector = (keys, forward, right, worldUp, out) => {
  out.set(0, 0, 0);
  if (keys.has('KeyW') || keys.has('ArrowUp')) out.add(forward);
  if (keys.has('KeyS') || keys.has('ArrowDown')) out.sub(forward);
  if (keys.has('KeyD') || keys.has('ArrowRight')) out.add(right);
  if (keys.has('KeyA') || keys.has('ArrowLeft')) out.sub(right);
  if (keys.has('Space')) out.add(worldUp);
  if (keys.has('ShiftLeft') || keys.has('ShiftRight') || keys.has('KeyC') || keys.has('KeyQ')) {
    out.sub(worldUp);
  }
  if (out.lengthSq() > 1e-6) out.normalize();
  return out;
};

const stepSpectatorFrame = (s, dt) => {
  if (!s.attached || s.disposed) return false;
  const clampedDt = clamp(dt || 0, 0.001, 0.1);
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
  s.targetPitch = clamp(s.targetPitch - dy * sensitivity, -MAX_PITCH, MAX_PITCH);
  s.onWake?.();
};

const createInputHandlers = (s, reset, setSpeedMultiplier, notify) => {
  const onCanvasClick = (event) => {
    if (!s.attached || s.disposed || event.target.closest?.(HUD_SELECTOR)) return;
    if (document.pointerLockElement === s.host) return;
    try {
      const res = s.host.requestPointerLock?.();
      if (res && typeof res.catch === 'function') res.catch(() => {});
    } catch {
      // Click-drag fallback remains active if PointerLock is declined.
    }
  };
  const onPointerLockChange = () => {
    const next = s.attached && document.pointerLockElement === s.host;
    if (next === s.locked) return;
    s.locked = next;
    if (!next) s.dragging = false;
    notify();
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
    const dx = event.movementX || event.clientX - s.lastX;
    const dy = event.movementY || event.clientY - s.lastY;
    s.lastX = event.clientX;
    s.lastY = event.clientY;
    applyLookDelta(s, dx, dy, DRAG_SENSITIVITY);
  };
  const onPointerUp = () => {
    s.dragging = false;
  };
  const onKeyDown = (event) => {
    if (!s.attached || s.disposed || (!s.locked && isEditableTarget(event.target))) return;
    if (event.ctrlKey || event.metaKey || event.altKey) return;
    if (event.code === 'Escape' && s.locked) return document.exitPointerLock?.();
    if (event.code === 'KeyR') {
      event.preventDefault();
      return reset();
    }
    if (PREVENT_KEYS.has(event.code)) event.preventDefault();
    s.keys.add(event.code);
    s.onWake?.();
  };
  const onKeyUp = (event) => s.keys.delete(event.code);
  const onBlur = () => {
    s.keys.clear();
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
    onPointerLockChange,
    onPointerDown,
    onPointerMove,
    onPointerUp,
    onKeyDown,
    onKeyUp,
    onBlur,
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
  window[fn]('keydown', h.onKeyDown);
  window[fn]('keyup', h.onKeyUp);
  window[fn]('blur', h.onBlur);
  document[fn]('pointerlockchange', h.onPointerLockChange);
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
    const clamped = Math.round(clamp(next, MIN_SPEED, MAX_SPEED) * 100) / 100;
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
    s.pitch = s.targetPitch = clamp(derived.pitch, -MAX_PITCH, MAX_PITCH);
    applyYawPitch(camera, s.yaw, s.pitch);
    notify();
    onWake?.();
  };
  const handlers = createInputHandlers(s, reset, setSpeedMultiplier, notify);
  const attach = () => {
    if (s.attached || s.disposed) return;
    s.attached = true;
    syncFromCamera();
    toggleListeners(s, handlers, true);
    notify();
  };
  const detach = () => {
    if (!s.attached) return;
    s.attached = false;
    s.keys.clear();
    s.dragging = false;
    if (document.pointerLockElement === host) document.exitPointerLock?.();
    s.locked = false;
    toggleListeners(s, handlers, false);
    notify();
  };
  return {
    mode: 'fly',
    attach,
    detach,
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
      s.baseSpeed = clamp(radius * 0.34, 4, 52);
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
