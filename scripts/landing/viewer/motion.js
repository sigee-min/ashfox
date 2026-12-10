import * as THREE from 'three';
import {
  clipAnimatedScaleNodeNames,
  collectGltfExpressionVariants,
  resetGltfExpressionVariants,
  resetUnanimatedExpressionVariants,
} from '../../../packages/render-core/src/expressionPose.ts';
import {
  applyAshfoxLoop,
  isAshfoxLoopClip,
} from '../../../library/sdk/three/adapters/v185/index.ts';

export const createMotionController = (reducedQuery) => {
  let mixer = null;
  let clips = [];
  let action = null;
  let activeClip = null;
  let playing = false;
  let userOverride = 'none';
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
    userOverride = 'none';
  };

  const applyClip = (name, start = true, instant = false) => {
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

  const select = (name, start = true, instant = false) => {
    if (start) userOverride = 'play';
    return applyClip(name, start, instant);
  };

  const attach = (root, animations, previewClip = undefined) => {
    dispose();
    expressionVariants = collectGltfExpressionVariants(root);
    mixer = new THREE.AnimationMixer(root);
    clips = Array.isArray(animations) ? animations : [];
    const autoplay = clips.length > 0 && !reducedQuery.matches;
    playing = autoplay;
    if (!clips.length) return;
    const requested =
      typeof previewClip === 'string' && previewClip.length > 0
        ? previewClip
        : root?.userData?.ashfoxPreviewClip;
    const preferred = (requested && clips.find((c) => c.name === requested)?.name) || clips[0].name;
    applyClip(preferred, autoplay, true);
  };

  const syncReducedMotion = () => {
    if (!action || !clips.length) return;
    if (reducedQuery.matches) {
      if (userOverride !== 'play' && playing) {
        playing = false;
        action.paused = true;
      }
      return;
    }
    if (userOverride === 'none' && !playing) {
      if (isFinished()) action.time = 0;
      playing = true;
      action.paused = false;
    }
  };

  return {
    attach,
    select,
    syncReducedMotion,
    setPlaying: (next) => {
      playing = Boolean(next) && clips.length > 0;
      userOverride = playing ? 'play' : 'pause';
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
    replay: (options = undefined) => {
      const auto = Boolean(options?.auto);
      if (!mixer || !clips.length) return;
      if (auto && (reducedQuery.matches || userOverride === 'pause')) return;
      if (!auto) userOverride = 'play';
      if (!action) {
        applyClip(clips[0].name, true, true);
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
