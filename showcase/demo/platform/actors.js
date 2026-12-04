import * as THREE from 'three';
import { clone as cloneSkinned } from 'three/addons/utils/SkeletonUtils.js';

const TAU = Math.PI * 2;

/** Wraps an angle into [-PI, PI). */
export const wrapAngle = (a) => {
  const w = (((a + Math.PI) % TAU) + TAU) % TAU;
  return w - Math.PI;
};

/** Turns `current` towards `target` by at most `maxStep` radians along the shortest arc. */
export const faceYaw = (current, target, maxStep) => {
  const delta = wrapAngle(target - current);
  const step = Math.max(-maxStep, Math.min(maxStep, delta));
  return wrapAngle(current + step);
};

const LOWER_LOD_RE = /(?:^|_)LOD[1-9]$/i;

const cloneTemplate = (template) => {
  const source = template?.isObject3D ? template : template?.scene;
  if (!source?.isObject3D) return new THREE.Group();
  return cloneSkinned(source);
};

/**
 * Builds an animated instance of a model template from the asset library.
 * Templates without animations (or missing clip names) are tolerated: `play` returns false.
 *
 * @param {{scene:THREE.Object3D, animations?:THREE.AnimationClip[]}|THREE.Object3D} template
 * @param {{castShadow?:boolean}} [opts]
 */
export const createRig = (template, { castShadow = true } = {}) => {
  const object = cloneTemplate(template);
  object.traverse((o) => {
    // Rigs draw LOD0 only: LOD2 is an unskinned proxy that would stand still behind the
    // animated body (e.g. a corpse). Far units switch to crowd proxies via kit sim LOD instead.
    if (LOWER_LOD_RE.test(o.name || '')) o.visible = false;
    if (!o.isMesh) return;
    if (o.isSkinnedMesh) o.frustumCulled = false;
    o.castShadow = castShadow;
    o.receiveShadow = castShadow;
  });
  const mixer = new THREE.AnimationMixer(object);
  const animations = template?.isObject3D ? [] : template?.animations || [];
  const clips = new Map(animations.map((clip) => [clip.name, clip]));
  let current = null;
  let action = null;
  let loopCurrent = true;

  const play = (
    name,
    { loop = true, fade = 0.2, rate = 1, clamp = true, restart = false } = {},
  ) => {
    const clip = clips.get(name);
    if (!clip) return false;
    if (current === name && !restart) {
      action.setEffectiveTimeScale(rate);
      return true;
    }
    const next = mixer.clipAction(clip);
    next.reset();
    next.enabled = true;
    next.setEffectiveTimeScale(rate);
    next.setEffectiveWeight(1);
    next.setLoop(loop ? THREE.LoopRepeat : THREE.LoopOnce, loop ? Infinity : 1);
    next.clampWhenFinished = !loop && clamp;
    next.play();
    if (action && action !== next) {
      if (fade > 0) action.crossFadeTo(next, fade, false);
      else action.stop();
    }
    current = name;
    action = next;
    loopCurrent = loop;
    return true;
  };

  const duration = (name) => clips.get(name)?.duration ?? 0;

  return {
    object,
    mixer,
    clips,
    get current() {
      return current;
    },
    has: (name) => clips.has(name),
    duration,
    play,
    /** Seconds into the current clip (wraps for loops, clamps at the end for one-shots). */
    timeIn: () => (action ? action.time : 0),
    /** True when the current one-shot clip has reached its end. */
    isDone: () => Boolean(action && !loopCurrent && action.time >= duration(current) - 1e-4),
    stop: () => {
      mixer.stopAllAction();
      current = null;
      action = null;
    },
    update: (dt) => {
      if (action) mixer.update(dt);
    },
    findNode: (name) => object.getObjectByName(name) || null,
    dispose: () => {
      mixer.stopAllAction();
      mixer.uncacheRoot(object);
      object.removeFromParent();
      current = null;
      action = null;
    },
  };
};
