import * as THREE from 'three';
import {
  clipAnimatedScaleNodeNames,
  collectGltfExpressionVariants,
  resetGltfExpressionVariants,
  resetUnanimatedExpressionVariants,
} from '../../../packages/render-core/src/expressionPose.ts';
import {
  bindEffect,
  applyAshfoxLoop,
  isAshfoxLoopClip,
} from '../../../packages/library/sdk/three/adapters/v185/index.ts';

export const createMotionController = (reducedQuery) => {
  let effect = null;
  let mixer = null;
  let clips = [];
  let action = null;
  let activeClip = null;
  let playback = 'idle';
  let speed = 1;
  let expressionVariants = [];
  let activeClipScaleNames = new Set();
  const trackedActions = new Set();

  const isPlaying = (state) => state === 'automatic' || state === 'explicit';

  const setPlayback = (state) => {
    playback = state;
    if (action) action.paused = !isPlaying(playback);
  };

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
    effect?.dispose();
    effect = null;
    trackedActions.clear();
    expressionVariants = [];
    activeClipScaleNames = new Set();
    clips = [];
    action = null;
    activeClip = null;
    playback = 'idle';
  };

  const applyClip = (name, nextPlayback, instant) => {
    const clip = mixer && (clips.find((c) => c.name === name) || clips[0]);
    if (!clip) return null;
    const next = mixer.clipAction(clip);
    const nextScaleNames = clipAnimatedScaleNodeNames(clip);
    const animatesExpressions =
      hasAnimatedExpressions(activeClipScaleNames) || hasAnimatedExpressions(nextScaleNames);
    const shouldCrossfade = Boolean(
      action &&
      action !== next &&
      !instant &&
      !reducedQuery.matches &&
      isPlaying(nextPlayback) &&
      !animatesExpressions,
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
    setPlayback(nextPlayback);
    action.play();
    activeClip = clip.name;
    mixer.timeScale = speed;
    if (!isPlaying(playback) || !shouldCrossfade) {
      mixer.update(0);
      effect.pose(action.time);
      resetUnanimatedExpressionVariants(expressionVariants, activeClipScaleNames);
    }
    return activeClip;
  };

  const select = (name, start = true, instant = false) => {
    const nextPlayback = start ? 'explicit' : playback === 'finished' ? 'paused' : playback;
    return applyClip(name, nextPlayback, instant);
  };

  const attach = (root, animations, previewClip = undefined) => {
    dispose();
    effect = bindEffect(root);
    effect.pose(0);
    expressionVariants = collectGltfExpressionVariants(root);
    mixer = new THREE.AnimationMixer(root);
    clips = effect.clips(Array.isArray(animations) ? animations : []);
    if (!clips.length) return;
    const requested =
      typeof previewClip === 'string' && previewClip.length > 0
        ? previewClip
        : root?.userData?.ashfoxPreviewClip;
    const preferred = (requested && clips.find((c) => c.name === requested)?.name) || clips[0].name;
    applyClip(preferred, reducedQuery.matches ? 'reduced' : 'automatic', true);
  };

  const syncReducedMotion = () => {
    if (!action || !clips.length) return;
    if (reducedQuery.matches && playback === 'automatic') {
      setPlayback('reduced');
    } else if (!reducedQuery.matches && playback === 'reduced') {
      setPlayback('automatic');
    }
  };

  return {
    attach,
    select,
    syncReducedMotion,
    setPlaying: (next) => {
      if (!action) return;
      // Playing a finished one-shot clip starts it over, as the engine would.
      if (next && isFinished()) action.time = 0;
      setPlayback(next ? 'explicit' : 'paused');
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
      action.paused = !isPlaying(playback);
      mixer.update(0);
      effect.pose(action.time);
      mixer.timeScale = prev;
      resetUnanimatedExpressionVariants(expressionVariants, activeClipScaleNames);
    },
    replay: (options = undefined) => {
      const auto = Boolean(options?.auto);
      if (!mixer || !clips.length) return;
      if (auto && (reducedQuery.matches || playback === 'paused')) return;
      const nextPlayback = auto ? 'automatic' : 'explicit';
      if (!action) {
        applyClip(clips[0].name, nextPlayback, true);
        return;
      }
      mixer.stopAllAction();
      resetGltfExpressionVariants(expressionVariants);
      action.reset();
      setPlayback(nextPlayback);
      action.play();
      mixer.timeScale = speed;
      mixer.update(0);
      effect.pose(action.time);
      resetUnanimatedExpressionVariants(expressionVariants, activeClipScaleNames);
    },
    update: (delta) => {
      if (!mixer || !isPlaying(playback)) return;
      mixer.update(delta);
      effect.pose(action.time);
      resetUnanimatedExpressionVariants(expressionVariants, activeClipScaleNames);
      // A one-shot clip that reached its end holds the last frame and stops playing.
      if (isFinished()) setPlayback('finished');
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
        playing: isPlaying(playback),
        speed,
        time,
        duration,
        progress: duration > 0 ? Math.min(1, Math.max(0, time / duration)) : 0,
      };
    },
    dispose,
  };
};
