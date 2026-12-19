import * as THREE from 'three';
import { FLY_MOVEMENT_CODES } from '../../../apps/site/src/studio/state.js';

const MAX_PITCH = THREE.MathUtils.degToRad(88);
const HUD_SELECTOR = '[data-hud-3d], [data-motion-bar], [data-spectator-hud], .afx-hud';
const pointerLockRequests = new WeakMap();

const yawPitchFromDir = (dir) => ({
  yaw: Math.atan2(-dir.x, -dir.z),
  pitch: Math.asin(THREE.MathUtils.clamp(dir.y, -0.999, 0.999)),
});

const applyYawPitch = (camera, yaw, pitch) => {
  camera.rotation.order = 'YXZ';
  camera.rotation.set(pitch, yaw, 0, 'YXZ');
};

/** Minecraft Spectator-style free-fly CameraController strategy (`Orbit | Fly`). */
export const createSpectatorCameraController = ({
  camera,
  host,
  reducedQuery,
  onWake,
  onStateChange,
}) => {
  const doc = host.ownerDocument;
  const lockReq = { phase: 'pending' };
  const keys = new Set();
  const homePos = new THREE.Vector3(0, 48, 96);
  const homeTarget = new THREE.Vector3(0, 12, 0);
  const targetPos = new THREE.Vector3();
  const forward = new THREE.Vector3();
  const right = new THREE.Vector3();
  const move = new THREE.Vector3();
  const dir = new THREE.Vector3();
  const worldUp = new THREE.Vector3(0, 1, 0);
  let attached = false;
  let disposed = false;
  let dragging = false;
  let lastX = 0;
  let lastY = 0;
  let locked = false;
  let listeningLock = false;
  let speedMultiplier = 1.0;
  let baseSpeed = 24;
  let minFloorY = -60;
  let yaw = 0;
  let pitch = -0.25;
  let targetYaw = 0;
  let targetPitch = -0.25;

  const getState = () => ({
    mode: 'fly',
    speedMultiplier,
    locked,
    yaw,
    pitch,
    position: camera.position.toArray(),
  });
  const notify = () => onStateChange?.(getState());
  const applyLook = (dx, dy, sens) => {
    targetYaw -= dx * sens;
    targetPitch = THREE.MathUtils.clamp(targetPitch - dy * sens, -MAX_PITCH, MAX_PITCH);
    onWake?.();
  };
  const setSpeedMultiplier = (next) => {
    const clamped = Math.round(THREE.MathUtils.clamp(next, 0.2, 8.0) * 100) / 100;
    if (clamped !== speedMultiplier) {
      speedMultiplier = clamped;
      notify();
    }
    return speedMultiplier;
  };
  const syncFromCamera = () => {
    camera.getWorldDirection(dir);
    ({ yaw, pitch } = yawPitchFromDir(dir));
    targetYaw = yaw;
    targetPitch = pitch;
    targetPos.copy(camera.position);
    applyYawPitch(camera, yaw, pitch);
  };

  // Document-wide pointer-lock events outlive a host swap, so a retired request stays tracked until settled.
  const ownPhase = () => (pointerLockRequests.get(doc) === lockReq ? lockReq.phase : null);
  const clearLock = () => ownPhase() && pointerLockRequests.delete(doc);
  const releaseLock = () => {
    const pending = pointerLockRequests.get(doc);
    if (pending && (pending !== lockReq || pending.phase === 'releasing')) return;
    lockReq.phase = 'releasing';
    pointerLockRequests.set(doc, lockReq);
    doc.exitPointerLock?.();
  };
  const syncLockListeners = () => {
    const need = attached || ownPhase() !== null;
    if (need === listeningLock) return;
    listeningLock = need;
    const fn = need ? 'addEventListener' : 'removeEventListener';
    doc[fn]('pointerlockchange', onLockChange);
    doc[fn]('pointerlockerror', onLockError);
  };
  const onLockChange = () => {
    const owned = doc.pointerLockElement === host;
    const phase = ownPhase();
    if ((owned && phase === 'pending') || (!owned && phase === 'releasing')) clearLock();
    else if (owned && phase === 'retired') releaseLock();
    const pending = pointerLockRequests.get(doc);
    const next = attached && owned && (!pending || pending.phase === 'pending');
    if (next !== locked) {
      locked = next;
      if (!next) dragging = false;
      notify();
    }
    syncLockListeners();
  };
  const onLockError = () => {
    if (ownPhase() !== 'releasing') clearLock();
    syncLockListeners();
  };

  const onCanvasClick = (e) => {
    if (!attached || disposed || e.target.closest?.(HUD_SELECTOR)) return;
    if (pointerLockRequests.has(doc) || doc.pointerLockElement || !host.requestPointerLock) return;
    lockReq.phase = 'pending';
    pointerLockRequests.set(doc, lockReq);
    try {
      host.requestPointerLock()?.catch(() => {});
    } catch {
      onLockError();
    }
  };
  const onPointerDown = (e) => {
    if (!attached || disposed || e.button !== 0 || locked || e.target.closest?.(HUD_SELECTOR))
      return;
    dragging = true;
    lastX = e.clientX;
    lastY = e.clientY;
  };
  const onPointerMove = (e) => {
    if (!attached || disposed) return;
    if (locked) return applyLook(e.movementX || 0, e.movementY || 0, 0.0024);
    if (!dragging) return;
    applyLook(e.clientX - lastX, e.clientY - lastY, 0.0042);
    lastX = e.clientX;
    lastY = e.clientY;
  };
  const onPointerUp = () => (dragging = false);
  const clearKeys = () => keys.clear();
  const onBlur = () => (clearKeys(), (dragging = false));
  const onWheel = (e) => {
    if (!attached || disposed) return;
    e.preventDefault();
    const d = Math.sign(e.deltaY);
    if (d !== 0) setSpeedMultiplier(speedMultiplier * (d < 0 ? 1.15 : 1 / 1.15));
  };
  const bindInputs = (bind) => {
    const fn = bind ? 'addEventListener' : 'removeEventListener';
    for (const [t, evt, handler, opts] of [
      [host, 'click', onCanvasClick],
      [host, 'pointerdown', onPointerDown],
      [host, 'wheel', onWheel, bind ? { passive: false } : undefined],
      [window, 'pointermove', onPointerMove],
      [window, 'pointerup', onPointerUp],
      [window, 'blur', onBlur],
      [doc, 'focusin', clearKeys],
      [doc, 'visibilitychange', onBlur],
    ])
      t[fn](evt, handler, opts);
  };
  const detach = () => {
    if (!attached) return;
    attached = dragging = locked = false;
    keys.clear();
    bindInputs(false);
    if (ownPhase() === 'pending') lockReq.phase = 'retired';
    if (doc.pointerLockElement === host) releaseLock();
    syncLockListeners();
    notify();
  };
  const hasDir = (name) => FLY_MOVEMENT_CODES[name].some((code) => keys.has(code));

  return {
    mode: 'fly',
    attach: () => {
      if (attached || disposed) return;
      attached = true;
      syncFromCamera();
      bindInputs(true);
      syncLockListeners();
      notify();
    },
    detach,
    pressKey: (code) => {
      keys.add(code);
      onWake?.();
    },
    releaseKey: (code) => keys.delete(code),
    update: (dt) => {
      if (!attached || disposed) return false;
      const clampedDt = THREE.MathUtils.clamp(dt || 0, 0.001, 0.1);
      const instant = Boolean(reducedQuery?.matches);
      const lookAlpha = instant ? 1 : 1 - Math.exp(-18 * clampedDt);
      const moveAlpha = instant ? 1 : 1 - Math.exp(-12 * clampedDt);
      const lookMoved = Math.abs(targetYaw - yaw) > 1e-5 || Math.abs(targetPitch - pitch) > 1e-5;
      yaw += (targetYaw - yaw) * lookAlpha;
      pitch += (targetPitch - pitch) * lookAlpha;
      applyYawPitch(camera, yaw, pitch);
      camera.getWorldDirection(forward).normalize();
      right.crossVectors(forward, worldUp);
      if (right.lengthSq() < 1e-6) right.set(Math.cos(yaw), 0, -Math.sin(yaw));
      else right.normalize();
      move.set(0, 0, 0);
      if (hasDir('forward')) move.add(forward);
      if (hasDir('backward')) move.sub(forward);
      if (hasDir('right')) move.add(right);
      if (hasDir('left')) move.sub(right);
      if (hasDir('up')) move.add(worldUp);
      if (hasDir('down')) move.sub(worldUp);
      if (move.lengthSq() > 1e-6) {
        targetPos.addScaledVector(move.normalize(), baseSpeed * speedMultiplier * clampedDt);
        targetPos.y = Math.max(minFloorY, targetPos.y);
      }
      if (camera.position.distanceToSquared(targetPos) > 1e-7) {
        camera.position.lerp(targetPos, moveAlpha);
        return true;
      }
      camera.position.copy(targetPos);
      return lookMoved || keys.size > 0;
    },
    reset: () => {
      camera.position.copy(homePos);
      targetPos.copy(homePos);
      dir.copy(homeTarget).sub(homePos).normalize();
      ({ yaw, pitch } = yawPitchFromDir(dir));
      targetYaw = yaw;
      targetPitch = pitch = THREE.MathUtils.clamp(pitch, -MAX_PITCH, MAX_PITCH);
      applyYawPitch(camera, yaw, pitch);
      notify();
      onWake?.();
    },
    resize: (w, h) => {
      if (!w || !h) return;
      camera.aspect = w / h;
      camera.updateProjectionMatrix();
    },
    getState,
    dispose: () => {
      if (disposed) return;
      detach();
      disposed = true;
    },
    syncFromCamera,
    setBoundsContext: (radius, floorY) => {
      baseSpeed = THREE.MathUtils.clamp(radius * 0.34, 4, 52);
      minFloorY = Number.isFinite(floorY) ? floorY - 32 : -60;
    },
    setHomePose: (pos, target) => {
      homePos.copy(pos);
      homeTarget.copy(target);
    },
    setSpeedMultiplier,
    getSpeedMultiplier: () => speedMultiplier,
    isLocked: () => locked,
  };
};
