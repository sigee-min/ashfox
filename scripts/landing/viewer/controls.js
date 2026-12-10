import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { computeWorldFrustumPlanes } from '../../../library/sdk/three/adapters/v185/index.ts';
import { shortcutOwner } from '../../../apps/site/src/studio/state.js';
import { createSpectatorCameraController } from './spectatorCamera.js';
export { createMotionController } from './motion.js';

const DEFAULT_AZIMUTH = Math.PI + 0.65;
const PRESET_ANGLES = Object.freeze({
  iso: { azimuth: DEFAULT_AZIMUTH, elevation: 0.28 },
  reset: { azimuth: DEFAULT_AZIMUTH, elevation: 0.28 },
  front: { azimuth: Math.PI, elevation: 0.14 },
  side: { azimuth: Math.PI * 1.5, elevation: 0.14 },
  top: { azimuth: Math.PI, elevation: Math.PI * 0.45 },
});

const offsetFromAngles = (azimuth, elevation, distance) => {
  const cosElev = Math.cos(elevation);
  return new THREE.Vector3(
    Math.sin(azimuth) * cosElev * distance,
    Math.sin(elevation) * distance,
    Math.cos(azimuth) * cosElev * distance,
  );
};

export const createStudioControls = (rendererOrTarget, host, reducedMotionQuery, onStateChange) => {
  const eventTarget = rendererOrTarget?.domElement ?? rendererOrTarget;
  const camera = new THREE.PerspectiveCamera(34, 1, 0.01, 1000);
  const controls = new OrbitControls(camera);
  controls.enabled = false;
  host.tabIndex = 0;
  controls.enableDamping = true;
  controls.dampingFactor = 0.08;
  controls.minPolarAngle = 0.05;
  controls.maxPolarAngle = Math.PI - 0.12;
  controls.autoRotateSpeed = 1.6;

  let center = new THREE.Vector3();
  let radius = 1;
  let framingDistance = 0;
  let baseEnablePan = false;
  let shiftPanActive = false;
  let requestedAutoRotate = false;
  let activePreset = 'iso';
  let activeMode = 'orbit';
  let inputActive = false;
  let transition = null;
  let worldHomePose = null;
  const dirScratch = new THREE.Vector3();

  const spectator = createSpectatorCameraController({
    camera,
    host,
    reducedQuery: reducedMotionQuery,
    onStateChange: () => onStateChange?.(),
  });

  const syncAutoRotate = () => {
    controls.autoRotate = Boolean(
      inputActive && activeMode === 'orbit' && requestedAutoRotate && !reducedMotionQuery.matches,
    );
  };

  const fitDistance = () => {
    const w = host.clientWidth || 320;
    const h = host.clientHeight || 280;
    const aspect = w / Math.max(1, h);
    return radius * (aspect < 1 ? 2.85 : aspect >= 1.2 ? 2.15 : 2.5);
  };

  const cancelTransition = () => {
    transition = null;
  };
  controls.addEventListener('start', cancelTransition);

  // Allow Shift-drag panning cleanly even when default pan is disabled on compact models.
  const onPointerDown = (event) => {
    if (!inputActive || activeMode !== 'orbit') return;
    if (event.shiftKey && !baseEnablePan) {
      shiftPanActive = true;
      controls.enablePan = true;
    }
  };
  const onPointerUp = () => {
    if (shiftPanActive) {
      shiftPanActive = false;
      controls.enablePan = baseEnablePan;
    }
  };
  eventTarget.addEventListener('pointerdown', onPointerDown, {
    capture: true,
  });
  window.addEventListener('pointerup', onPointerUp);

  const moveCameraTo = (pos, target, instant = false) => {
    if (instant || reducedMotionQuery.matches) {
      transition = null;
      controls.target.copy(target);
      camera.position.copy(pos);
      controls.update(0);
      return;
    }
    transition = { pos: pos.clone(), target: target.clone() };
  };

  const attachOrbitInput = () => {
    controls.connect(eventTarget);
    controls.enabled = true;
    syncAutoRotate();
  };

  const orbitStrategy = {
    mode: 'orbit',
    attach: () => {
      camera.getWorldDirection(dirScratch);
      const orbitDist = Math.min(Math.max(2, radius * 0.45), 64);
      controls.target.copy(camera.position).addScaledVector(dirScratch, orbitDist);
      attachOrbitInput();
      controls.update(0);
    },
    detach: () => {
      transition = null;
      controls.autoRotate = false;
      controls.enabled = false;
      controls.disconnect();
    },
    update: (delta) => {
      if (transition) {
        const alpha = 1 - Math.exp(-10 * Math.max(delta, 0.001));
        camera.position.lerp(transition.pos, alpha);
        controls.target.lerp(transition.target, alpha);
        if (
          camera.position.distanceTo(transition.pos) < radius * 0.002 &&
          controls.target.distanceTo(transition.target) < radius * 0.002
        ) {
          camera.position.copy(transition.pos);
          controls.target.copy(transition.target);
          transition = null;
        }
      }
      controls.update(delta);
    },
    resize: (w, h) => {
      camera.aspect = w / h;
      camera.updateProjectionMatrix();
      const nextDistance = fitDistance();
      if (framingDistance > 0 && !transition) {
        camera.position
          .sub(controls.target)
          .multiplyScalar(nextDistance / framingDistance)
          .add(controls.target);
      }
      framingDistance = nextDistance;
      controls.update(0);
    },
  };

  const setMode = (nextMode) => {
    const resolved = nextMode === 'fly' ? 'fly' : 'orbit';
    if (resolved === activeMode) return activeMode;
    if (inputActive) {
      if (activeMode === 'fly') spectator.detach();
      else orbitStrategy.detach();
    }
    activeMode = resolved;
    if (inputActive) {
      if (activeMode === 'fly') spectator.attach();
      else orbitStrategy.attach();
    }
    return activeMode;
  };

  const resetFromInput = () => {
    setPreset('reset');
    if (activeMode === 'orbit') onStateChange?.();
  };
  const onDblClick = () => {
    if (inputActive) resetFromInput();
  };
  const ownsInput = (event) =>
    host.isConnected &&
    !host.closest('[hidden]') &&
    (host.closest('[data-studio-stage]') ||
      document.pointerLockElement === host ||
      (event.target?.nodeType && host.contains(event.target)));

  const onKeyDown = (event) => {
    if (!ownsInput(event) || shortcutOwner(event, activeMode) !== 'camera') {
      spectator.releaseKey(event.code);
      return;
    }
    event.preventDefault();
    if (event.code === 'KeyR') resetFromInput();
    else spectator.pressKey(event.code);
  };
  const onKeyUp = (event) => spectator.releaseKey(event.code);
  const attachInput = () => {
    if (inputActive) return;
    inputActive = true;
    window.addEventListener('keydown', onKeyDown);
    window.addEventListener('keyup', onKeyUp);
    if (activeMode === 'fly') spectator.attach();
    else attachOrbitInput();
  };
  const detachInput = () => {
    if (!inputActive) return;
    inputActive = false;
    window.removeEventListener('keydown', onKeyDown);
    window.removeEventListener('keyup', onKeyUp);
    if (activeMode === 'fly') spectator.detach();
    else orbitStrategy.detach();
    onPointerUp();
  };
  eventTarget.addEventListener('dblclick', onDblClick);

  const frameBounds = (
    bounds,
    { domain = 'model', enableZoom = false, enablePan, cameraMode, worldRoot, worldMeta } = {},
  ) => {
    center = bounds.getCenter(new THREE.Vector3());
    radius = Math.max(0.25, bounds.getSize(new THREE.Vector3()).length() * 0.5);
    const isWorld = domain === 'world';
    baseEnablePan =
      enablePan !== undefined ? Boolean(enablePan) : domain === 'structure' || isWorld;
    controls.enablePan = baseEnablePan;
    controls.enableZoom = Boolean(enableZoom);
    let goal;
    let spawnTarget = center;
    if (isWorld) {
      const frustum = computeWorldFrustumPlanes(worldRoot ?? { userData: { worldMeta } });
      const spawn = (worldMeta ?? worldRoot?.userData?.worldMeta)?.cameraSpawn;
      camera.near = frustum.near;
      camera.far = frustum.far;
      camera.fov = spawn?.fovDeg ?? 46;
      controls.minDistance = spawn?.minDistance ?? 6;
      controls.maxDistance = spawn?.maxDistance ?? Math.max(120, frustum.size * 1.4);
      if (spawn) {
        goal = new THREE.Vector3(...spawn.position);
        spawnTarget = new THREE.Vector3(...spawn.target);
      } else {
        goal = center
          .clone()
          .add(offsetFromAngles(0.66, 0.34, Math.min(Math.max(radius * 0.35, 42), 68)));
      }
      worldHomePose = { pos: goal.clone(), target: spawnTarget.clone() };
    } else {
      worldHomePose = null;
      camera.fov = 34;
      controls.minDistance = Math.max(0.15, radius * 0.6);
      controls.maxDistance = Math.max(6, radius * 14);
      camera.near = Math.min(0.1, Math.max(0.005, radius * 0.02));
      camera.far = Math.max(200, radius * 80);
      framingDistance = fitDistance();
      goal = center.clone().add(offsetFromAngles(DEFAULT_AZIMUTH, 0.28, framingDistance));
    }
    camera.updateProjectionMatrix();
    framingDistance = fitDistance();
    activePreset = 'iso';
    spectator.setBoundsContext(radius, bounds.min.y);
    spectator.setHomePose(goal, spawnTarget);
    moveCameraTo(goal, spawnTarget, true);
    setMode(cameraMode || (isWorld ? 'fly' : 'orbit'));
    if (activeMode === 'fly') spectator.syncFromCamera();
    syncAutoRotate();
  };

  const resize = () => {
    const w = host.clientWidth || 320;
    const h = host.clientHeight || 280;
    if (activeMode === 'fly') spectator.resize(w, h);
    else orbitStrategy.resize(w, h);
    return { w, h };
  };

  const setPreset = (preset, instant = false) => {
    if (activeMode === 'fly' && preset === 'reset') {
      spectator.reset();
      return 'reset';
    }
    if (activeMode === 'fly') setMode('orbit');
    if (preset === 'reset' && worldHomePose) {
      activePreset = 'reset';
      moveCameraTo(worldHomePose.pos, worldHomePose.target, instant);
      return activePreset;
    }
    const key = PRESET_ANGLES[preset] ? preset : 'iso';
    activePreset = key;
    const { azimuth, elevation } = PRESET_ANGLES[key];
    const dist = fitDistance();
    const target = key === 'reset' ? center : controls.target;
    const goal = target.clone().add(offsetFromAngles(azimuth, elevation, dist));
    moveCameraTo(goal, target, instant);
    return activePreset;
  };

  const setAngle = (angleOrPreset) => {
    if (typeof angleOrPreset === 'string' && PRESET_ANGLES[angleOrPreset]) {
      return setPreset(angleOrPreset);
    }
    if (activeMode === 'fly') setMode('orbit');
    const rad = Number(angleOrPreset);
    if (Number.isNaN(rad)) return setPreset('iso');
    activePreset = 'custom';
    const dist = fitDistance();
    const goal = center
      .clone()
      .add(new THREE.Vector3(Math.sin(rad) * dist, dist * 0.28, Math.cos(rad) * dist));
    moveCameraTo(goal, center, false);
    return activePreset;
  };

  const setAutoRotate = (enabled) => {
    requestedAutoRotate = Boolean(enabled);
    syncAutoRotate();
    return controls.autoRotate;
  };

  const setInteraction = ({ enableZoom, enablePan } = {}) => {
    if (enableZoom !== undefined) controls.enableZoom = Boolean(enableZoom);
    if (enablePan !== undefined) {
      baseEnablePan = Boolean(enablePan);
      if (!shiftPanActive) controls.enablePan = baseEnablePan;
    }
  };

  const update = (delta) => {
    if (activeMode === 'fly') spectator.update(delta);
    else orbitStrategy.update(delta);
  };

  return {
    camera,
    controls,
    attachInput,
    detachInput,
    frameBounds,
    resize,
    setPreset,
    setAngle,
    setAutoRotate,
    setInteraction,
    setMode,
    setSpeedMultiplier: (mult) => spectator.setSpeedMultiplier(mult),
    syncAutoRotate,
    update,
    getState: () => ({
      autoRotate: controls.autoRotate,
      cameraPreset: activePreset,
      cameraMode: activeMode,
      flySpeed: spectator.getSpeedMultiplier(),
      pointerLocked: spectator.isLocked(),
    }),
    dispose: () => {
      controls.removeEventListener('start', cancelTransition);
      eventTarget.removeEventListener('pointerdown', onPointerDown, {
        capture: true,
      });
      eventTarget.removeEventListener('dblclick', onDblClick);
      window.removeEventListener('pointerup', onPointerUp);
      detachInput();
      spectator.dispose();
      if (controls.domElement) controls.dispose();
    },
  };
};
