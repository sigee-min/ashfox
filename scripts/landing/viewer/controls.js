import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import {
  clipAnimatedScaleNodeNames,
  collectGltfExpressionVariants,
  resetGltfExpressionVariants,
  resetUnanimatedExpressionVariants,
} from '../../../packages/render-core/src/expressionPose.ts';
import { applyAshfoxLoop, isAshfoxLoopClip } from '../../../packages/render-core/src/glbPrepare.ts';
import { createSpectatorCameraController } from './spectatorCamera.js';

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
  const controls = new OrbitControls(camera, eventTarget);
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
  let transition = null;
  const dirScratch = new THREE.Vector3();

  const spectator = createSpectatorCameraController({
    camera,
    host,
    reducedQuery: reducedMotionQuery,
    onStateChange: () => onStateChange?.(),
  });

  const syncAutoRotate = () => {
    controls.autoRotate = Boolean(
      activeMode === 'orbit' && requestedAutoRotate && !reducedMotionQuery.matches,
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
    if (activeMode !== 'orbit') return;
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

  const orbitStrategy = {
    mode: 'orbit',
    attach: () => {
      camera.getWorldDirection(dirScratch);
      const orbitDist = Math.min(Math.max(2, radius * 0.45), 64);
      controls.target.copy(camera.position).addScaledVector(dirScratch, orbitDist);
      controls.enabled = true;
      controls.update(0);
      syncAutoRotate();
    },
    detach: () => {
      transition = null;
      controls.autoRotate = false;
      controls.enabled = false;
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
    reset: () => {
      const dist = fitDistance();
      const goal = center.clone().add(offsetFromAngles(DEFAULT_AZIMUTH, 0.28, dist));
      moveCameraTo(goal, center, false);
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
    if (activeMode === 'fly') spectator.detach();
    else orbitStrategy.detach();
    activeMode = resolved;
    if (activeMode === 'fly') spectator.attach();
    else orbitStrategy.attach();
    return activeMode;
  };

  const frameBounds = (
    bounds,
    { domain = 'model', enableZoom = false, enablePan, cameraMode } = {},
  ) => {
    center = bounds.getCenter(new THREE.Vector3());
    radius = Math.max(0.25, bounds.getSize(new THREE.Vector3()).length() * 0.5);

    const isWorld = domain === 'world';
    baseEnablePan =
      enablePan !== undefined ? Boolean(enablePan) : domain === 'structure' || isWorld;
    controls.enablePan = baseEnablePan;
    controls.enableZoom = Boolean(enableZoom);
    controls.minDistance = Math.max(0.15, radius * (isWorld ? 0.06 : 0.6));
    controls.maxDistance = Math.max(6, radius * 14);
    camera.near = isWorld ? 0.4 : Math.min(0.1, Math.max(0.005, radius * 0.02));
    camera.far = Math.max(isWorld ? 4000 : 200, radius * 80);
    camera.updateProjectionMatrix();

    framingDistance = fitDistance();
    activePreset = 'iso';
    const spawnDist = isWorld ? radius * 0.88 : framingDistance;
    const spawnElev = isWorld ? 0.36 : 0.28;
    const spawnAzimuth = isWorld ? 0.66 : DEFAULT_AZIMUTH;
    const goal = center.clone().add(offsetFromAngles(spawnAzimuth, spawnElev, spawnDist));
    spectator.setBoundsContext(radius, bounds.min.y);
    spectator.setHomePose(goal, center);
    moveCameraTo(goal, center, true);
    const targetMode = cameraMode || (isWorld ? 'fly' : 'orbit');
    setMode(targetMode);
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
      window.removeEventListener('pointerup', onPointerUp);
      spectator.dispose();
      controls.dispose();
    },
  };
};

export const createMotionController = (reducedQuery) => {
  let mixer = null;
  let clips = [];
  let action = null;
  let activeClip = null;
  let playing = false;
  let speed = 1;
  let expressionVariants = [];
  let activeClipScaleNames = new Set();
  const trackedActions = new Set();

  const isFinished = () =>
    Boolean(action) &&
    action.loop !== THREE.LoopRepeat &&
    action.time >= (action.getClip().duration || 0);

  const hasAnimatedExpressions = (scaleNames) =>
    expressionVariants.some((entry) => entry.matchNames.some((name) => scaleNames.has(name)));

  const dispose = () => {
    if (mixer) {
      mixer.stopAllAction();
      if (mixer.getRoot()) mixer.uncacheRoot(mixer.getRoot());
      mixer = null;
    }
    trackedActions.clear();
    expressionVariants = [];
    activeClipScaleNames = new Set();
    clips = [];
    action = null;
    activeClip = null;
  };

  const select = (name, start = true, instant = false) => {
    const clip = mixer && (clips.find((c) => c.name === name) || clips[0]);
    if (!clip) return null;
    if (start) playing = true;
    const next = mixer.clipAction(clip);
    const nextScaleNames = clipAnimatedScaleNodeNames(clip);
    const bothAnimateExpr =
      hasAnimatedExpressions(activeClipScaleNames) && hasAnimatedExpressions(nextScaleNames);
    const shouldCrossfade = Boolean(
      action && action !== next && !instant && !reducedQuery.matches && playing && !bothAnimateExpr,
    );
    if (action !== next) {
      if (!shouldCrossfade) {
        mixer.stopAllAction();
      } else {
        for (const tracked of trackedActions) {
          if (tracked !== action && tracked !== next) tracked.stop();
        }
        action.fadeOut(0.2);
        next.fadeIn(0.2);
      }
    }
    trackedActions.add(next);
    activeClipScaleNames = nextScaleNames;
    resetGltfExpressionVariants(expressionVariants);
    action = next;
    applyAshfoxLoop(action, isAshfoxLoopClip(clip));
    action.reset();
    action.paused = !playing;
    action.play();
    activeClip = clip.name;
    mixer.timeScale = speed;
    if (!playing || !shouldCrossfade) {
      mixer.update(0);
      resetUnanimatedExpressionVariants(expressionVariants, activeClipScaleNames);
    }
    return activeClip;
  };

  const attach = (root, animations) => {
    dispose();
    expressionVariants = collectGltfExpressionVariants(root);
    mixer = new THREE.AnimationMixer(root);
    clips = Array.isArray(animations) ? animations : [];
    playing = clips.length > 0 && !reducedQuery.matches;
    if (!clips.length) return;
    const preferred = clips.find((c) => c.name === 'wing_display')?.name || clips[0].name;
    select(preferred, !reducedQuery.matches, true);
  };

  return {
    attach,
    select,
    setPlaying: (next) => {
      playing = Boolean(next) && clips.length > 0;
      if (!action) return;
      // Playing a finished one-shot clip starts it over, as the engine would.
      if (playing && isFinished()) action.time = 0;
      action.paused = !playing;
    },
    setSpeed: (rate) => {
      const val = Number(rate);
      speed = Number.isFinite(val) && val > 0 ? Math.min(4, Math.max(0.1, val)) : 1;
      if (mixer) mixer.timeScale = speed;
    },
    seek: (norm01) => {
      if (!mixer || !action) return;
      for (const tracked of trackedActions) {
        if (tracked !== action) tracked.stop();
      }
      action.enabled = true;
      action.setEffectiveWeight(1);
      action.time =
        Math.min(1, Math.max(0, Number(norm01) || 0)) * (action.getClip().duration || 0);
      const prev = mixer.timeScale;
      mixer.timeScale = 1;
      // A finished one-shot clip is paused by three.js; scrubbing resumes it if playing.
      action.paused = !playing;
      mixer.update(0);
      mixer.timeScale = prev;
      resetUnanimatedExpressionVariants(expressionVariants, activeClipScaleNames);
    },
    replay: () => {
      if (!mixer || !clips.length) return;
      if (!action) {
        select(clips[0].name, true, true);
        return;
      }
      mixer.stopAllAction();
      resetGltfExpressionVariants(expressionVariants);
      playing = true;
      action.reset();
      action.paused = false;
      action.play();
      mixer.timeScale = speed;
      mixer.update(0);
      resetUnanimatedExpressionVariants(expressionVariants, activeClipScaleNames);
    },
    update: (delta) => {
      if (!mixer || !playing) return;
      mixer.update(delta);
      resetUnanimatedExpressionVariants(expressionVariants, activeClipScaleNames);
      // A one-shot clip that reached its end holds the last frame and stops playing.
      if (isFinished()) playing = false;
    },
    getExpressionVariantScales: () =>
      expressionVariants.map(({ object, isNeutral }) => ({
        id: object.userData?.ashfoxId || object.userData?.name || object.name,
        isNeutral,
        scale: object.scale.toArray(),
      })),
    getState: () => {
      const duration = action ? action.getClip().duration || 0 : 0;
      const time =
        !action || !(duration > 0)
          ? 0
          : action.loop === THREE.LoopRepeat
            ? action.time % duration
            : Math.min(action.time, duration);
      return {
        clips: clips.map((c) => c.name),
        activeClip,
        playing,
        speed,
        time,
        duration,
        progress: duration > 0 ? Math.min(1, Math.max(0, time / duration)) : 0,
      };
    },
    dispose,
  };
};
