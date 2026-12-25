import * as THREE from 'three';
import { alignWeaponGripToMount, applyEquippedOffhandIk, indexActorBones } from './armIk';
import {
  AshfoxEquipError,
  alignEquipNodeToMount,
  isArmorEquippedEntry,
  readAshfoxArmorMeta,
  readAshfoxRigMeta,
  validateEquipBinding,
} from './armor';
import { placementPhase, type AshfoxInstance } from './assets';
import { applyAshfoxLoop, isAshfoxLoopClip } from './glbPrepare';
import {
  CAM_SCRATCH,
  animLodInterval,
  buildLodGroup,
  collectAnchors,
  createGenerationTracker,
  holdPosedLod,
  matchHitZone,
  resolveRelUrl,
  resolveSocketMount,
  resolveWorldPos,
} from './helpers';
import type {
  AshfoxActor,
  AshfoxActorLayer,
  AshfoxActorLayerState,
  AshfoxActorLifecycleState,
  AshfoxActorMotionPurpose,
  AshfoxCueCallback,
  AshfoxCueEvent,
  AshfoxCueRecord,
  AshfoxDamageStateKind,
  AshfoxDeathOptions,
  AshfoxHooksDoc,
  AshfoxManifest,
  AshfoxManifestAsset,
  AshfoxPlayOptions,
  AshfoxRigMeta,
} from './types';
import type { AshfoxServices } from './vfx';

const ASHFOX_DEATH_CLIP_RE =
  /(?:^|[_-])(?:death|die|dying|collapse|fall_dead|topple|slump)(?:$|[_-])/i;
const ACTOR_LAYERS: readonly AshfoxActorLayer[] = ['base', 'upper', 'full'];
const BASE_ROLES = new Set(['root', 'hips', 'tail']);
const UPPER_ROLES = new Set(['spine', 'chest', 'neck', 'head', 'digit', 'prop']);
const BASE_NAMES = new Set([
  'root',
  'pelvis',
  'hips',
  'left_leg',
  'left_shin',
  'left_foot',
  'right_leg',
  'right_shin',
  'right_foot',
]);
const UPPER_NAMES = new Set([
  'spine',
  'chest',
  'neck',
  'head',
  'jaw',
  'left_arm',
  'left_forearm',
  'left_hand',
  'right_arm',
  'right_forearm',
  'right_hand',
  'weapon',
]);
const BASE_PREFIXES = [
  'tail',
  'front_',
  'back_',
  'thigh_',
  'shin_',
  'foot_',
  'leg_',
  'paw_',
  'hock_',
];
const UPPER_PREFIXES = ['ear_', 'wing_', 'arm_', 'hand_'];
const CUE_DEDUP_EPS = 1e-5;
const BOUNDARY_EPS = 1e-9;
const MAX_LOOP_WRAPS = 1_000_000;

export type AshfoxActorLayerErrorCode =
  | 'layer.missing-clip'
  | 'layer.invalid-duration'
  | 'layer.invalid-time-scale'
  | 'layer.invalid-weight'
  | 'layer.invalid-layer'
  | 'layer.unknown-joint'
  | 'layer.channel-outside-mask';

export class AshfoxActorLayerError extends Error {
  readonly code: AshfoxActorLayerErrorCode;
  readonly layer: string;

  constructor(code: AshfoxActorLayerErrorCode, message: string, layer: string) {
    super(message);
    this.name = 'AshfoxActorLayerError';
    this.code = code;
    this.layer = layer;
  }
}

interface LayerSlot {
  readonly layer: AshfoxActorLayer;
  clipName: string | null;
  sourceClip: THREE.AnimationClip | null;
  action: THREE.AnimationAction | null;
  slotIndex: 0 | 1;
  outgoingName: string | null;
  outgoingAction: THREE.AnimationAction | null;
  cues: readonly AshfoxCueRecord[];
  time: number;
  duration: number;
  cycle: number;
  loop: boolean;
  timeScale: number;
  purpose: AshfoxActorMotionPurpose | undefined;
  firstTick: boolean;
  weight: number;
  weightFrom: number;
  weightTo: number;
  weightElapsed: number;
  weightDuration: number;
  fadeElapsed: number;
  fadeDuration: number;
  inWeight: number;
  outWeight: number;
  outStartWeight: number;
  outScale: number;
  outScaleFrom: number;
  stopWhenWeightZero: boolean;
  readonly lastDedupAt: Map<string, number>;
}

interface SkeletonMasks {
  readonly all: Set<string>;
  readonly base: Set<string>;
  readonly upper: Set<string>;
}

interface LayerEngine {
  readonly root: THREE.Object3D;
  readonly services: AshfoxServices;
  readonly listeners: Map<string, Set<AshfoxCueCallback>>;
  readonly clipCache: Map<string, THREE.AnimationClip>;
  readonly layers: Record<AshfoxActorLayer, LayerSlot>;
  readonly vPos: THREE.Vector3;
  readonly vDir: THREE.Vector3;
  anchors: Record<string, THREE.Object3D>;
  skeletonMasks: SkeletonMasks;
  mixer: THREE.AnimationMixer;
  cueOwner: object;
  actorTime: number;
}

const createLayerSlot = (layer: AshfoxActorLayer): LayerSlot => ({
  layer,
  clipName: null,
  sourceClip: null,
  action: null,
  slotIndex: 0,
  outgoingName: null,
  outgoingAction: null,
  cues: [],
  time: 0,
  duration: 0,
  cycle: 0,
  loop: false,
  timeScale: 1,
  purpose: undefined,
  firstTick: true,
  weight: 0,
  weightFrom: 0,
  weightTo: 0,
  weightElapsed: 0,
  weightDuration: 0,
  fadeElapsed: 0,
  fadeDuration: 0,
  inWeight: 0,
  outWeight: 0,
  outStartWeight: 0,
  outScale: 0,
  outScaleFrom: 0,
  stopWhenWeightZero: false,
  lastDedupAt: new Map(),
});

const clearLayerSlot = (slot: LayerSlot): void => {
  slot.action?.stop();
  slot.action?.setEffectiveWeight(0);
  slot.outgoingAction?.stop();
  slot.outgoingAction?.setEffectiveWeight(0);
  slot.clipName = null;
  slot.sourceClip = null;
  slot.action = null;
  slot.outgoingName = null;
  slot.outgoingAction = null;
  slot.cues = [];
  slot.time = 0;
  slot.duration = 0;
  slot.cycle = 0;
  slot.loop = false;
  slot.timeScale = 1;
  slot.purpose = undefined;
  slot.firstTick = true;
  slot.weight = 0;
  slot.weightFrom = 0;
  slot.weightTo = 0;
  slot.weightElapsed = 0;
  slot.weightDuration = 0;
  slot.fadeElapsed = 0;
  slot.fadeDuration = 0;
  slot.inWeight = 0;
  slot.outWeight = 0;
  slot.outStartWeight = 0;
  slot.outScale = 0;
  slot.outScaleFrom = 0;
  slot.stopWhenWeightZero = false;
  slot.lastDedupAt.clear();
};

const bumpMotionEpoch = (root: THREE.Object3D): void => {
  const ud = root.userData as { __ashfoxMotionEpoch?: number };
  ud.__ashfoxMotionEpoch = (ud.__ashfoxMotionEpoch ?? 0) + 1;
};

const disposeClonedSkeletons = (target: THREE.Object3D): void => {
  target.traverse((obj) => {
    if ((obj as THREE.SkinnedMesh).isSkinnedMesh) (obj as THREE.SkinnedMesh).skeleton?.dispose();
  });
};

const classifyJointRole = (
  id: string,
  role: string | undefined,
  limb: string | undefined,
  tags: readonly string[] | undefined,
): 'base' | 'upper' | undefined => {
  if (role) {
    if (BASE_ROLES.has(role) || limb === 'leg') return 'base';
    if (UPPER_ROLES.has(role) || limb === 'arm' || limb === 'wing') return 'upper';
  }
  if (tags?.includes('expression-variant') || id.includes('/head/face/')) return 'upper';
  if (BASE_NAMES.has(id) || BASE_PREFIXES.some((p) => id.startsWith(p))) return 'base';
  if (UPPER_NAMES.has(id) || UPPER_PREFIXES.some((p) => id.startsWith(p))) return 'upper';
  return undefined;
};

const addMaskKey = (set: Set<string>, id: string): void => {
  set.add(id);
  const san = THREE.PropertyBinding.sanitizeNodeName(id);
  if (san !== id) set.add(san);
  const flat = id.replace(/\//g, '');
  if (flat !== id) set.add(flat);
};

const buildSkeletonMasks = (bones: Record<string, THREE.Object3D>): SkeletonMasks => {
  const all = new Set<string>();
  const base = new Set<string>();
  const upper = new Set<string>();
  for (const id of Object.keys(bones)) {
    const ud = bones[id]!.userData as
      { ashfox?: { role?: string; limb?: string }; ashfoxTags?: readonly string[] } | undefined;
    const bucket = classifyJointRole(id, ud?.ashfox?.role, ud?.ashfox?.limb, ud?.ashfoxTags);
    addMaskKey(all, id);
    if (bucket === 'base') addMaskKey(base, id);
    else if (bucket === 'upper') addMaskKey(upper, id);
  }
  return { all, base, upper };
};

const parseTrackTargetName = (trackName: string): string => {
  const nodeName = THREE.PropertyBinding.parseTrackName(trackName).nodeName;
  const slash = nodeName.lastIndexOf('/');
  return slash >= 0 ? nodeName.slice(slash + 1) : nodeName;
};

const resolveValidatedMask = (
  layer: AshfoxActorLayer,
  explicitMask: readonly string[] | undefined,
  masks: SkeletonMasks,
): ReadonlySet<string> => {
  const roleSet = layer === 'base' ? masks.base : layer === 'upper' ? masks.upper : masks.all;
  if (!explicitMask) return roleSet;
  if (explicitMask.length === 0) {
    throw new AshfoxActorLayerError(
      'layer.channel-outside-mask',
      `Layer "${layer}" explicit mask must be non-empty.`,
      layer,
    );
  }
  const subset = new Set<string>();
  for (const joint of explicitMask) {
    if (!masks.all.has(joint)) {
      throw new AshfoxActorLayerError(
        'layer.unknown-joint',
        `Unknown skeleton joint "${joint}" in mask for layer "${layer}".`,
        layer,
      );
    }
    if (layer !== 'full' && !roleSet.has(joint)) {
      throw new AshfoxActorLayerError(
        'layer.channel-outside-mask',
        `Joint "${joint}" is outside the validated role mask for layer "${layer}".`,
        layer,
      );
    }
    subset.add(joint);
  }
  return subset;
};

const validateTrackTargets = (
  clip: THREE.AnimationClip,
  layer: AshfoxActorLayer,
  mask: ReadonlySet<string>,
  hasExplicitMask: boolean,
): void => {
  if (clip.tracks.length === 0 || (layer === 'full' && !hasExplicitMask && mask.size === 0)) return;
  for (let i = 0; i < clip.tracks.length; i += 1) {
    const target = parseTrackTargetName(clip.tracks[i]!.name);
    if (!mask.has(target)) {
      throw new AshfoxActorLayerError(
        'layer.channel-outside-mask',
        `Clip "${clip.name}" animates joint "${target}" outside layer "${layer}" mask.`,
        layer,
      );
    }
  }
};

const readClipPurpose = (
  clip: THREE.AnimationClip,
  override?: AshfoxActorMotionPurpose,
): AshfoxActorMotionPurpose | undefined =>
  override ??
  (clip.userData as { ashfoxPurpose?: AshfoxActorMotionPurpose } | undefined)?.ashfoxPurpose;

const readSortedCues = (clip: THREE.AnimationClip): readonly AshfoxCueRecord[] => {
  const raw = (clip.userData as { ashfoxCues?: AshfoxCueRecord[] } | undefined)?.ashfoxCues;
  return raw && raw.length > 0 ? [...raw].sort((a, b) => a.time - b.time) : [];
};

const isDedupCue = (name: string): boolean =>
  name === 'hitstop' ||
  name.startsWith('footstep') ||
  name.startsWith('contact') ||
  name.startsWith('impact') ||
  name.endsWith('_hitstop') ||
  name.endsWith('_contact') ||
  name.endsWith('_impact');

const assertFiniteNonNegative = (
  value: number,
  code: AshfoxActorLayerErrorCode,
  label: string,
  layer: string,
): void => {
  if (!Number.isFinite(value) || value < 0) {
    throw new AshfoxActorLayerError(
      code,
      `Malformed ${label} (${value}) on layer "${layer}".`,
      layer,
    );
  }
};

const assertValidWeight = (weight: number, layer: string): void => {
  if (!Number.isFinite(weight) || weight < 0 || weight > 1) {
    throw new AshfoxActorLayerError(
      'layer.invalid-weight',
      `Malformed weight (${weight}) on layer "${layer}"; expected [0, 1].`,
      layer,
    );
  }
};

const assertLayerName = (layer: string): AshfoxActorLayer => {
  if (layer === 'base' || layer === 'upper' || layer === 'full') return layer;
  throw new AshfoxActorLayerError(
    'layer.invalid-layer',
    `Unknown animation layer "${layer}"; expected "base", "upper", or "full".`,
    layer,
  );
};

const setWeightTarget = (
  slot: LayerSlot,
  weight: number,
  duration: number,
  stop: boolean,
): void => {
  slot.weightFrom = slot.weight;
  slot.outScaleFrom = slot.outScale;
  slot.weightTo = weight;
  slot.weightElapsed = 0;
  slot.weightDuration = duration;
  slot.stopWhenWeightZero = stop;
  if (duration === 0) {
    slot.weight = weight;
    slot.outScale = weight;
  }
};

const advanceLayerFade = (slot: LayerSlot, dt: number): void => {
  if (slot.weightDuration > 0 && slot.weightElapsed < slot.weightDuration) {
    slot.weightElapsed = Math.min(slot.weightDuration, slot.weightElapsed + dt);
    const t = slot.weightElapsed / slot.weightDuration;
    slot.weight = slot.weightFrom + (slot.weightTo - slot.weightFrom) * t;
    slot.outScale = slot.outScaleFrom + (slot.weightTo - slot.outScaleFrom) * t;
    if (slot.weightElapsed >= slot.weightDuration) {
      slot.weight = slot.weightTo;
      slot.outScale = slot.weightTo;
      slot.weightDuration = 0;
      if (slot.stopWhenWeightZero && slot.weight === 0) clearLayerSlot(slot);
    }
  }
  if (slot.fadeDuration > 0 && slot.fadeElapsed < slot.fadeDuration) {
    slot.fadeElapsed = Math.min(slot.fadeDuration, slot.fadeElapsed + dt);
    const t = slot.fadeElapsed / slot.fadeDuration;
    slot.inWeight = t;
    slot.outWeight = slot.outStartWeight * (1 - t);
    if (slot.fadeElapsed >= slot.fadeDuration) {
      slot.fadeDuration = 0;
      slot.inWeight = 1;
      slot.outWeight = 0;
      slot.outStartWeight = 0;
      slot.outgoingAction?.stop();
      slot.outgoingAction?.setEffectiveWeight(0);
      slot.outgoingAction = null;
      slot.outgoingName = null;
    }
  }
};

const slotIncoming = (slot: LayerSlot): number => (slot.action ? slot.weight * slot.inWeight : 0);

const slotOutgoing = (slot: LayerSlot): number =>
  slot.outgoingAction ? slot.outWeight * slot.outScale : 0;

const applySlotWeights = (slot: LayerSlot, scale: number): void => {
  slot.action?.setEffectiveWeight(slotIncoming(slot) * scale);
  slot.outgoingAction?.setEffectiveWeight(slotOutgoing(slot) * scale);
};

const fullBodyOverride = (eng: LayerEngine): number => {
  const full = eng.layers.full;
  return Math.min(1, Math.max(0, slotIncoming(full) + slotOutgoing(full)));
};

const syncAllLayerWeights = (eng: LayerEngine): void => {
  const override = fullBodyOverride(eng);
  applySlotWeights(eng.layers.full, 1);
  applySlotWeights(eng.layers.base, 1 - override);
  applySlotWeights(eng.layers.upper, 1 - override);
};

const getCachedClip = (
  eng: LayerEngine,
  clip: THREE.AnimationClip,
  layer: AshfoxActorLayer,
  slotIndex: 0 | 1,
): THREE.AnimationClip => {
  const key = `${clip.name}\0${layer}\0${slotIndex}`;
  let cached = eng.clipCache.get(key);
  if (!cached) {
    cached = new THREE.AnimationClip(key, clip.duration, clip.tracks);
    cached.userData = clip.userData;
    eng.clipCache.set(key, cached);
  }
  return cached;
};

const emitEngineCue = (
  eng: LayerEngine,
  cue: AshfoxCueRecord,
  layer: AshfoxActorLayer,
  cycle: number,
): void => {
  const anchorObj =
    (cue.anchor && Object.hasOwn(eng.anchors, cue.anchor) ? eng.anchors[cue.anchor] : undefined) ??
    eng.root;
  if (cue.kind === 'vfx') {
    void eng.services.spawnVfx(cue.name, anchorObj, eng.cueOwner);
    return;
  }
  if (cue.kind === 'sound') {
    void eng.services.playSound(cue.name, anchorObj, eng.cueOwner);
    return;
  }
  anchorObj.updateWorldMatrix(true, false);
  anchorObj.getWorldPosition(eng.vPos);
  anchorObj.getWorldDirection(eng.vDir);
  const ev: AshfoxCueEvent = {
    name: cue.name,
    kind: cue.kind,
    time: cue.time,
    layer,
    cycle,
    anchor: cue.anchor,
    worldPosition: [eng.vPos.x, eng.vPos.y, eng.vPos.z],
    worldDirection: [eng.vDir.x, eng.vDir.y, eng.vDir.z],
    data: cue.payload ?? {},
  };
  const named = eng.listeners.get(cue.name);
  if (named) for (const cb of named) cb(ev);
  const any = eng.listeners.get('*');
  if (any) for (const cb of any) cb(ev);
};

const emitCueIfNotDedup = (
  eng: LayerEngine,
  slot: LayerSlot,
  cue: AshfoxCueRecord,
  cycle: number,
  eventActorTime: number,
): void => {
  if (isDedupCue(cue.name)) {
    const key = `${cue.kind}\0${cue.name}\0${cue.anchor ?? ''}`;
    const last = slot.lastDedupAt.get(key);
    if (last !== undefined && Math.abs(eventActorTime - last) <= CUE_DEDUP_EPS) return;
    slot.lastDedupAt.set(key, eventActorTime);
  }
  emitEngineCue(eng, cue, slot.layer, cycle);
};

const computeLoopAdvance = (
  prev: number,
  delta: number,
  dur: number,
  cycle: number,
): { readonly wraps: number; readonly nextLocal: number } | null => {
  const total = prev + delta;
  if (!Number.isFinite(total) || total < prev) return null;
  const q = total / dur;
  if (!Number.isFinite(q) || q < 0) return null;
  let wraps = Math.floor(q);
  if (!Number.isSafeInteger(wraps) || wraps < 0 || wraps > MAX_LOOP_WRAPS) return null;
  let nextLocal = total - wraps * dur;
  if (nextLocal >= dur) {
    wraps += 1;
    nextLocal -= dur;
  } else if (nextLocal < 0) {
    wraps = Math.max(0, wraps - 1);
    nextLocal = total - wraps * dur;
  }
  if (!Number.isFinite(nextLocal) || nextLocal < 0 || nextLocal >= dur) nextLocal = 0;
  if (wraps > MAX_LOOP_WRAPS || !Number.isSafeInteger(cycle + wraps)) return null;
  return { wraps, nextLocal };
};

const canAdvanceSlot = (slot: LayerSlot, dt: number): boolean => {
  if (!slot.sourceClip) return true;
  const dur = Math.max(slot.duration, 0);
  const delta = dt * slot.timeScale;
  if (!Number.isFinite(dur) || !Number.isFinite(delta) || delta <= 0) return false;
  if (!Number.isFinite(slot.time + delta) || slot.time + delta < slot.time) return false;
  return !(slot.loop && dur > 0) || computeLoopAdvance(slot.time, delta, dur, slot.cycle) !== null;
};

const emitLoopCycleCues = (
  eng: LayerEngine,
  slot: LayerSlot,
  k: number,
  wraps: number,
  dur: number,
  prev: number,
  nextLocal: number,
  tickStart: number,
): void => {
  const cycle = slot.cycle + k;
  const skipPrev = slot.firstTick ? (t: number) => t < prev : (t: number) => t <= prev;
  for (let i = 0; i < slot.cues.length; i += 1) {
    const cue = slot.cues[i]!;
    if (cue.time < -BOUNDARY_EPS || cue.time > dur + BOUNDARY_EPS) continue;
    const t = Math.min(dur, Math.max(0, cue.time));
    if (k === 0 && skipPrev(t)) continue;
    if (k === wraps && t > nextLocal) continue;
    emitCueIfNotDedup(eng, slot, cue, cycle, tickStart + (k * dur + t - prev) / slot.timeScale);
  }
};

const fireLoopCues = (
  eng: LayerEngine,
  slot: LayerSlot,
  dt: number,
  allowEmit: boolean,
  dur: number,
): void => {
  const prev = slot.time;
  const adv = computeLoopAdvance(prev, dt * slot.timeScale, dur, slot.cycle);
  if (!adv) return;
  const { wraps, nextLocal } = adv;
  const tickStart = eng.actorTime - dt;
  if (allowEmit && slot.cues.length > 0) {
    for (let k = 0; k <= wraps; k += 1) {
      emitLoopCycleCues(eng, slot, k, wraps, dur, prev, nextLocal, tickStart);
    }
  }
  slot.time = nextLocal;
  slot.cycle += wraps;
};

const canUpdateActor = (
  eng: LayerEngine,
  lifecycle: AshfoxActorLifecycleState,
  deathTimer: number,
  pendingAnimDt: number,
  dt: number,
): boolean => {
  if (!Number.isFinite(dt) || dt <= 0) return false;
  if (lifecycle === 'dead' || lifecycle === 'despawning') return Number.isFinite(deathTimer + dt);
  return (
    Number.isFinite(eng.actorTime + dt) &&
    Number.isFinite(pendingAnimDt + dt) &&
    canAdvanceSlot(eng.layers.full, dt) &&
    canAdvanceSlot(eng.layers.base, dt) &&
    canAdvanceSlot(eng.layers.upper, dt)
  );
};

const fireOneShotCues = (
  eng: LayerEngine,
  slot: LayerSlot,
  dt: number,
  allowEmit: boolean,
  dur: number,
): void => {
  const prev = slot.time;
  const rawNext = prev + dt * slot.timeScale;
  const clamped = dur > 0 ? Math.min(rawNext, dur) : rawNext;
  const tickStart = eng.actorTime - dt;
  if (allowEmit && slot.cues.length > 0) {
    for (let i = 0; i < slot.cues.length; i += 1) {
      const cue = slot.cues[i]!;
      if (cue.time < -BOUNDARY_EPS || (dur > 0 && cue.time > dur + BOUNDARY_EPS)) continue;
      const t = dur > 0 ? Math.min(dur, Math.max(0, cue.time)) : cue.time;
      if ((slot.firstTick ? t >= prev : t > prev) && t <= clamped) {
        emitCueIfNotDedup(eng, slot, cue, slot.cycle, tickStart + (t - prev) / slot.timeScale);
      }
    }
  }
  slot.time = clamped;
};

const fireSlotCues = (eng: LayerEngine, slot: LayerSlot, dt: number, allowEmit: boolean): void => {
  if (!slot.sourceClip) return;
  const dur = Math.max(slot.duration, 0);
  if (slot.loop && dur > 0) fireLoopCues(eng, slot, dt, allowEmit, dur);
  else fireOneShotCues(eng, slot, dt, allowEmit, dur);
  slot.firstTick = false;
};

const validatePlayInputs = (
  clip: THREE.AnimationClip,
  opts: AshfoxPlayOptions | undefined,
  masks: SkeletonMasks,
): {
  readonly layer: AshfoxActorLayer;
  readonly transitionDuration: number;
  readonly timeScale: number;
  readonly weight: number;
} => {
  const layer = assertLayerName(opts?.layer ?? 'full');
  const transitionDuration = opts?.transitionDuration ?? 0;
  const timeScale = opts?.timeScale ?? 1;
  const weight = opts?.weight ?? 1;
  assertFiniteNonNegative(
    transitionDuration,
    'layer.invalid-duration',
    'transitionDuration',
    layer,
  );
  if (!Number.isFinite(timeScale) || timeScale <= 0) {
    throw new AshfoxActorLayerError(
      'layer.invalid-time-scale',
      `Malformed timeScale (${timeScale}) on layer "${layer}".`,
      layer,
    );
  }
  assertValidWeight(weight, layer);
  const resolvedMask = resolveValidatedMask(layer, opts?.mask, masks);
  validateTrackTargets(clip, layer, resolvedMask, opts?.mask !== undefined);
  return { layer, transitionDuration, timeScale, weight };
};

const prepareSlotTransition = (slot: LayerSlot, transitionDuration: number): void => {
  const captured = Math.min(1, Math.max(0, slotIncoming(slot) + slotOutgoing(slot)));
  slot.outgoingAction?.stop();
  slot.outgoingAction?.setEffectiveWeight(0);
  if (transitionDuration > 0 && slot.action !== null) {
    slot.outgoingAction = slot.action;
    slot.outgoingName = slot.clipName;
    slot.outStartWeight = captured;
    slot.outWeight = captured;
    slot.inWeight = 0;
    slot.slotIndex = slot.slotIndex === 0 ? 1 : 0;
  } else {
    slot.action?.stop();
    slot.action?.setEffectiveWeight(0);
    slot.outgoingAction = null;
    slot.outgoingName = null;
    slot.outStartWeight = 0;
    slot.outWeight = 0;
    slot.inWeight = transitionDuration > 0 ? 0 : 1;
  }
  slot.fadeElapsed = 0;
  slot.fadeDuration = transitionDuration;
};

const startEngineClip = (
  eng: LayerEngine,
  clip: THREE.AnimationClip,
  opts?: AshfoxPlayOptions,
): THREE.AnimationAction => {
  const { layer, transitionDuration, timeScale, weight } = validatePlayInputs(
    clip,
    opts,
    eng.skeletonMasks,
  );
  const slot = eng.layers[layer];
  const loop = opts?.loop ?? isAshfoxLoopClip(clip);
  const purpose = readClipPurpose(clip, opts?.purpose);
  const phaseMatch =
    layer === 'base' &&
    opts?.phaseMatch !== false &&
    slot.action !== null &&
    slot.loop &&
    loop &&
    slot.duration > 0 &&
    clip.duration > 0 &&
    slot.purpose === 'stride' &&
    purpose === 'stride';
  const nextTime = phaseMatch ? (slot.time / slot.duration) * clip.duration : 0;
  prepareSlotTransition(slot, transitionDuration);
  const action = eng.mixer.clipAction(getCachedClip(eng, clip, layer, slot.slotIndex));
  applyAshfoxLoop(action, loop);
  action.reset();
  action.setEffectiveTimeScale(timeScale);
  action.time = nextTime;
  action.play();
  slot.clipName = clip.name;
  slot.sourceClip = clip;
  slot.action = action;
  slot.cues = readSortedCues(clip);
  slot.time = nextTime;
  slot.duration = Math.max(clip.duration, 0);
  slot.cycle = 0;
  slot.loop = loop;
  slot.timeScale = timeScale;
  slot.purpose = purpose;
  slot.firstTick = nextTime === 0;
  slot.weight = weight;
  slot.weightFrom = weight;
  slot.weightTo = weight;
  slot.outScale = 1;
  slot.outScaleFrom = 1;
  slot.weightElapsed = 0;
  slot.weightDuration = 0;
  slot.stopWhenWeightZero = false;
  syncAllLayerWeights(eng);
  bumpMotionEpoch(eng.root);
  return action;
};

const readEngineLayerState = (eng: LayerEngine, layer: AshfoxActorLayer): AshfoxActorLayerState => {
  const slot = eng.layers[layer];
  const scale = layer === 'full' ? 1 : 1 - fullBodyOverride(eng);
  return {
    layer,
    clip: slot.clipName,
    outgoingClip: slot.outgoingName,
    time: slot.time,
    duration: slot.duration,
    cycle: slot.cycle,
    loop: slot.loop,
    timeScale: slot.timeScale,
    weight: slot.weight,
    effectiveWeight: slotIncoming(slot) * scale,
    fadeElapsed: slot.fadeElapsed,
    fadeDuration: slot.fadeDuration,
    cueAuthority: 'incoming',
  };
};

/** Standard glTF channels target distinct pivots, but repeated placements share their samplers. */
function structurePlayback(root: THREE.Object3D, clips: readonly THREE.AnimationClip[]) {
  const groups = new Map<number, THREE.Object3D[]>();
  root.traverse((node) => {
    const prop = node.userData.ashfoxProp as { clip: number } | undefined;
    if (!prop) return;
    const group = groups.get(prop.clip) ?? [];
    group.push(node);
    groups.set(prop.clip, group);
  });
  if (!groups.size) return;
  const bindings = [...groups].flatMap(([index, placements]) => {
    const clip = clips[index]!;
    const width = clip.tracks.length / placements.length;
    const samplers = clip.tracks
      .slice(0, width)
      .map((t) =>
        t.getInterpolation() === THREE.InterpolateDiscrete
          ? t.InterpolantFactoryMethodDiscrete()
          : t.InterpolantFactoryMethodLinear(),
      );
    const duration = Number(clip.userData.ashfoxDurationSeconds);
    const loop = isAshfoxLoopClip(clip);
    return placements.map((placement, i) => {
      const channels = clip.tracks.slice(i * width, (i + 1) * width).map((track, n) => {
        const binding = new THREE.PropertyBinding(root, track.name);
        const node = binding.node as THREE.Object3D;
        const property = THREE.PropertyBinding.parseTrackName(track.name).propertyName as
          'position' | 'quaternion' | 'scale';
        const target = node[property];
        return { target, rest: target.toArray(), sampler: samplers[n]! };
      });
      return { placement, channels, duration, loop };
    });
  });
  const point = new THREE.Vector3();
  return (time: number | null, eye?: THREE.Vector3) => {
    for (const { placement, channels, duration, loop } of bindings) {
      placement.updateWorldMatrix(true, false);
      const matrix = placement.matrixWorld;
      const live =
        time !== null &&
        (!eye || point.setFromMatrixPosition(matrix).distanceToSquared(eye) <= 32 * 32);
      const seek = live
        ? loop
          ? (time + duration * placementPhase(matrix)) % duration
          : Math.min(time, duration)
        : 0;
      for (const { target, rest, sampler } of channels)
        target.fromArray(live ? sampler.evaluate(seek) : rest);
    }
  };
}

interface AshfoxActorContext {
  readonly services: AshfoxServices;
  readonly getManifest: () => Promise<AshfoxManifest>;
  readonly baseUrl: string | undefined;
  readonly spawnChild: (assetId: string) => Promise<AshfoxActor>;
  readonly onDispose: () => void;
}

export function createActorInstance(
  id: string,
  instance: AshfoxInstance,
  asset: AshfoxManifestAsset,
  hooks: AshfoxHooksDoc | undefined,
  ctx: AshfoxActorContext,
): AshfoxActor {
  const { services, getManifest, baseUrl, spawnChild, onDispose } = ctx;
  const root = instance.root;
  let lod = buildLodGroup(root);
  let actorBones = indexActorBones(root);
  const eng: LayerEngine = {
    root,
    services,
    listeners: new Map(),
    clipCache: new Map(),
    layers: {
      base: createLayerSlot('base'),
      upper: createLayerSlot('upper'),
      full: createLayerSlot('full'),
    },
    vPos: new THREE.Vector3(),
    vDir: new THREE.Vector3(),
    anchors: collectAnchors(root, hooks),
    skeletonMasks: buildSkeletonMasks(actorBones),
    mixer: new THREE.AnimationMixer(root),
    cueOwner: {},
    actorTime: 0,
  };
  let hostRig: AshfoxRigMeta | undefined = readAshfoxRigMeta(root, asset.rig);
  const equipped = new Map<string, AshfoxActor>();
  const equipGen = createGenerationTracker();
  const damageGen = createGenerationTracker();
  let armorUnequipSeq = 0;
  let currentDamageState: AshfoxDamageStateKind =
    hooks?.damageState?.state ?? asset.damageState?.state ?? 'intact';
  let activeAssetId = id;
  let activeTemplate = instance.template;
  let activeClips = activeTemplate.animations;
  let furniture = structurePlayback(root, activeClips);
  let actorDisposed = false;
  let lifecycle: AshfoxActorLifecycleState = 'alive';
  let deathOpts: AshfoxDeathOptions | undefined;
  let deathTimer = 0;
  let deathBaseY = 0;
  let despawnDone = false;
  let pendingAnimDt = 0;
  let animFrame = 0;

  const holdLodForLayers = (): void => {
    const anyNonLoop = ACTOR_LAYERS.some(
      (key) => eng.layers[key].action !== null && !eng.layers[key].loop,
    );
    holdPosedLod(lod, lifecycle === 'dying' || lifecycle === 'dead' || anyNonLoop);
  };

  const enterDead = (): void => {
    lifecycle = 'dead';
    deathTimer = 0;
    pendingAnimDt = 0;
    holdPosedLod(lod, true);
  };

  const assertNotDisposed = (socket: string): void => {
    if (actorDisposed) {
      throw new AshfoxEquipError('equip.disposed', `Cannot equip onto disposed actor "${id}".`, {
        socket,
        hostRig: hostRig?.contract,
      });
    }
  };

  const validateChildArmor = (socket: string, child: AshfoxActor): THREE.Object3D =>
    validateEquipBinding(
      eng.anchors,
      hostRig,
      socket,
      readAshfoxArmorMeta(child.root, undefined, socket) ?? child.armor,
    );

  const commitEquippedChild = (
    socket: string,
    mount: THREE.Object3D,
    child: AshfoxActor | null,
  ): void => {
    equipped.get(socket)?.dispose();
    equipped.delete(socket);
    if (!child) return;
    mount.add(child.root);
    alignWeaponGripToMount(child);
    equipped.set(socket, child);
  };

  const unequipSocket = (socket: string): void => {
    equipGen.invalidate(socket);
    const prev = equipped.get(socket);
    if (!prev) return;
    prev.dispose();
    equipped.delete(socket);
    applyEquippedOffhandIk(root, eng.anchors, actorBones, equipped);
  };

  const commitDamageTemplate = (
    next: AshfoxInstance,
    target: AshfoxManifestAsset,
    nextAnchors: Record<string, THREE.Object3D>,
  ): void => {
    const saved = [...equipped.entries()];
    for (const [, ch] of saved) ch.root.removeFromParent();
    for (const ch of [...root.children]) {
      disposeClonedSkeletons(ch);
      root.remove(ch);
    }
    for (const ch of [...next.root.children]) root.add(ch);
    services.templates.release(activeTemplate);
    activeAssetId = target.id;
    activeTemplate = next.template;
    hostRig = readAshfoxRigMeta(next.root, target.rig ?? hostRig);
    eng.mixer.stopAllAction();
    eng.clipCache.clear();
    for (const name of ACTOR_LAYERS) clearLayerSlot(eng.layers[name]);
    activeClips = activeTemplate.animations;
    furniture = structurePlayback(root, activeClips);
    eng.mixer = new THREE.AnimationMixer(root);
    actorBones = indexActorBones(root);
    eng.skeletonMasks = buildSkeletonMasks(actorBones);
    pendingAnimDt = 0;
    animFrame = 0;
    lod = buildLodGroup(root);
    holdLodForLayers();
    eng.anchors = nextAnchors;
    for (const [s, ch] of saved) {
      const survivingMount = Object.hasOwn(eng.anchors, s) ? eng.anchors[s] : undefined;
      if (survivingMount) {
        survivingMount.add(ch.root);
        alignEquipNodeToMount(ch.root, ch.anchors);
      } else {
        ch.dispose();
        equipped.delete(s);
      }
    }
    if (equipped.size > 0) applyEquippedOffhandIk(root, eng.anchors, actorBones, equipped);
    bumpMotionEpoch(root);
  };

  const colliders = hooks?.colliders ?? asset.colliders;
  const actor: AshfoxActor = {
    id,
    root,
    get anchors() {
      return eng.anchors;
    },
    get rig() {
      return hostRig;
    },
    get armor() {
      return readAshfoxArmorMeta(root, asset.armor);
    },
    hooks,
    colliders,
    get lod() {
      return lod;
    },
    get damageState() {
      return currentDamageState;
    },
    get lifecycleState() {
      return lifecycle;
    },
    get isDead() {
      return lifecycle !== 'alive';
    },
    getAnchor: (name) => (Object.hasOwn(eng.anchors, name) ? eng.anchors[name] : undefined),
    getHitZone: (collider) =>
      lifecycle === 'alive' ? matchHitZone(root, colliders?.hitzones, collider) : undefined,
    async setDamageState(nextState) {
      if (actorDisposed) return;
      const gen = damageGen.next('state');
      const meta = hooks?.damageState ?? asset.damageState;
      const manifest = await getManifest();
      if (actorDisposed || !damageGen.isCurrent('state', gen)) return;
      const baseId = meta?.baseId ?? id.replace(/_(intact|damaged|destroyed)$/, '');
      const variantId = meta?.variants?.[nextState];
      const target = manifest.assets.find(
        (a) =>
          a.id === variantId ||
          (a.damageState?.baseId === baseId && a.damageState?.state === nextState) ||
          a.id === `${baseId}_${nextState}`,
      );
      const targetMeta = target?.damageState ?? (meta?.state === nextState ? meta : undefined);
      if (target?.model && target.id !== activeAssetId) {
        const next = await services.templates.instantiate(resolveRelUrl(target.model, baseUrl));
        if (actorDisposed || !damageGen.isCurrent('state', gen)) {
          services.templates.release(next.template);
          return;
        }
        let nextAnchors: Record<string, THREE.Object3D>;
        try {
          nextAnchors = collectAnchors(next.root, hooks);
        } catch (err) {
          services.templates.release(next.template);
          throw err;
        }
        commitDamageTemplate(next, target, nextAnchors);
      }
      currentDamageState = nextState;
      root.traverse((obj) => {
        const m = /^(?:damage_|.+_)(intact|damaged|destroyed)$/.exec(obj.name);
        if (m) obj.visible = m[1] === nextState;
      });
      if (nextState !== 'intact') {
        if (targetMeta?.breakVfx) void services.spawnVfx(targetMeta.breakVfx, root, eng.cueOwner);
        if (targetMeta?.breakSound)
          void services.playSound(targetMeta.breakSound, root, eng.cueOwner);
      }
      emitEngineCue(
        eng,
        { kind: 'event', time: eng.actorTime, name: 'damage_state', payload: { state: nextState } },
        'full',
        0,
      );
    },
    async equip(socket, assetId) {
      assertNotDisposed(socket);
      resolveSocketMount(eng.anchors, socket);
      if (assetId === null) {
        unequipSocket(socket);
        return null;
      }
      const gen = equipGen.next(socket);
      const armorEpoch = armorUnequipSeq;
      const child = await spawnChild(assetId);
      try {
        assertNotDisposed(socket);
        if (!equipGen.isCurrent(socket, gen)) {
          child.dispose();
          return null;
        }
        const childArmor = readAshfoxArmorMeta(child.root, undefined, socket) ?? child.armor;
        if (
          armorEpoch !== armorUnequipSeq &&
          isArmorEquippedEntry(socket, child.root, childArmor)
        ) {
          child.dispose();
          return null;
        }
        commitEquippedChild(socket, validateChildArmor(socket, child), child);
      } catch (err) {
        child.dispose();
        throw err;
      }
      applyEquippedOffhandIk(root, eng.anchors, actorBones, equipped);
      return child;
    },
    async equipArmorSet(pieces) {
      const entries = Object.entries(pieces);
      const lead = entries[0]?.[0] ?? 'armor_set';
      assertNotDisposed(lead);
      for (const [socket] of entries) resolveSocketMount(eng.anchors, socket);
      const tokens = new Map<string, number>();
      for (const [socket] of entries) tokens.set(socket, equipGen.next(socket));
      const armorEpoch = armorUnequipSeq;
      const isSetCurrent = (): boolean =>
        entries.every(([s]) => equipGen.isCurrent(s, tokens.get(s)!)) &&
        armorEpoch === armorUnequipSeq;
      const staged: { socket: string; mount: THREE.Object3D; child: AshfoxActor | null }[] = [];
      try {
        for (const [socket, assetId] of entries) {
          if (assetId === null) {
            staged.push({ socket, mount: resolveSocketMount(eng.anchors, socket), child: null });
            continue;
          }
          const child = await spawnChild(assetId);
          staged.push({ socket, mount: eng.anchors[socket]!, child });
          assertNotDisposed(socket);
          if (!isSetCurrent()) {
            for (const item of staged) item.child?.dispose();
            return {};
          }
          validateChildArmor(socket, child);
        }
        assertNotDisposed(lead);
        if (!isSetCurrent()) {
          for (const item of staged) item.child?.dispose();
          return {};
        }
        for (const item of staged) {
          item.mount = item.child
            ? validateChildArmor(item.socket, item.child)
            : resolveSocketMount(eng.anchors, item.socket);
        }
      } catch (err) {
        for (const item of staged) item.child?.dispose();
        throw err;
      }
      const result: Record<string, AshfoxActor | null> = {};
      for (const { socket, mount, child } of staged) {
        commitEquippedChild(socket, mount, child);
        result[socket] = child;
      }
      applyEquippedOffhandIk(root, eng.anchors, actorBones, equipped);
      return result;
    },
    unequip(socket) {
      unequipSocket(socket);
    },
    unequipAllArmor() {
      armorUnequipSeq += 1;
      equipGen.invalidateMatching((s) => s.startsWith('armor_'));
      let removed = false;
      for (const [socket, child] of [...equipped.entries()]) {
        if (!isArmorEquippedEntry(socket, child.root, child.armor)) continue;
        equipGen.invalidate(socket);
        child.dispose();
        equipped.delete(socket);
        removed = true;
      }
      if (removed) applyEquippedOffhandIk(root, eng.anchors, actorBones, equipped);
    },
    getEquippedArmor() {
      const out: Record<string, string> = {};
      for (const socket of [...equipped.keys()].sort()) {
        const child = equipped.get(socket)!;
        if (isArmorEquippedEntry(socket, child.root, child.armor)) out[socket] = child.id;
      }
      return out;
    },
    play(clipName, playOpts) {
      if (lifecycle !== 'alive') return null;
      const clip = activeClips.find((c) => c.name === clipName);
      if (!clip) {
        throw new AshfoxActorLayerError(
          'layer.missing-clip',
          `Missing animation clip "${clipName}" on actor "${id}".`,
          playOpts?.layer ?? 'full',
        );
      }
      const action = startEngineClip(eng, clip, playOpts);
      holdLodForLayers();
      return action;
    },
    setLayerWeight(layer, weight, transitionDuration = 0) {
      const validLayer = assertLayerName(layer);
      assertFiniteNonNegative(
        transitionDuration,
        'layer.invalid-duration',
        'transitionDuration',
        validLayer,
      );
      assertValidWeight(weight, validLayer);
      setWeightTarget(eng.layers[validLayer], weight, transitionDuration, false);
      syncAllLayerWeights(eng);
    },
    stopLayer(layer, transitionDuration = 0) {
      const validLayer = assertLayerName(layer);
      assertFiniteNonNegative(
        transitionDuration,
        'layer.invalid-duration',
        'transitionDuration',
        validLayer,
      );
      const slot = eng.layers[validLayer];
      if (transitionDuration === 0) clearLayerSlot(slot);
      else setWeightTarget(slot, 0, transitionDuration, true);
      syncAllLayerWeights(eng);
      holdLodForLayers();
      bumpMotionEpoch(root);
    },
    getLayerState: (layer) => readEngineLayerState(eng, assertLayerName(layer)),
    die(clipName, opts) {
      if (lifecycle !== 'alive') return null;
      lifecycle = 'dying';
      deathOpts = opts;
      deathTimer = 0;
      deathBaseY = root.position.y;
      despawnDone = false;
      services.retireOwner(eng.cueOwner);
      eng.cueOwner = {};
      clearLayerSlot(eng.layers.base);
      clearLayerSlot(eng.layers.upper);
      const clip =
        (clipName ? activeClips.find((c) => c.name === clipName) : undefined) ??
        activeClips.find((c) => ASHFOX_DEATH_CLIP_RE.test(c.name));
      if (!clip) {
        clearLayerSlot(eng.layers.full);
        enterDead();
        return null;
      }
      const action = startEngineClip(eng, clip, { layer: 'full', loop: false, timeScale: 1 });
      holdLodForLayers();
      return action;
    },
    stop() {
      furniture?.(null);
      furniture = undefined;
      for (const name of ACTOR_LAYERS) clearLayerSlot(eng.layers[name]);
      pendingAnimDt = 0;
      animFrame = 0;
      if (lifecycle === 'alive') holdPosedLod(lod, false);
      bumpMotionEpoch(root);
    },
    update(dt, cameraOrPos) {
      if (actorDisposed || !canUpdateActor(eng, lifecycle, deathTimer, pendingAnimDt, dt)) return;
      if (lifecycle === 'dead') {
        deathTimer += dt;
        if (deathOpts?.holdSeconds !== undefined && deathTimer >= deathOpts.holdSeconds) {
          lifecycle = 'despawning';
          deathTimer = 0;
        }
        return;
      }
      if (lifecycle === 'despawning') {
        deathTimer += dt;
        const u = Math.min(1, deathTimer / Math.max(0.01, deathOpts?.fadeSeconds ?? 1));
        root.position.y = deathBaseY - (deathOpts?.sinkMeters ?? 0.6) * u;
        if (u >= 1 && !despawnDone) {
          despawnDone = true;
          root.visible = false;
          deathOpts?.onDespawn?.();
          if (deathOpts?.autoDispose !== false) actor.dispose();
        }
        return;
      }
      eng.actorTime += dt;
      const eye = cameraOrPos ? resolveWorldPos(cameraOrPos, CAM_SCRATCH) : undefined;
      furniture?.(eng.actorTime, eye);
      for (let i = 0; i < ACTOR_LAYERS.length; i += 1)
        advanceLayerFade(eng.layers[ACTOR_LAYERS[i]!], dt);
      syncAllLayerWeights(eng);
      const interval = animLodInterval(root, eye);
      pendingAnimDt += dt;
      if (interval > 0 && animFrame % interval === 0) {
        eng.mixer.update(pendingAnimDt);
        pendingAnimDt = 0;
      }
      if (equipped.size > 0) applyEquippedOffhandIk(root, eng.anchors, actorBones, equipped);
      animFrame += 1;
      const fullOwnsCues = eng.layers.full.action !== null && eng.layers.full.weight > 0;
      fireSlotCues(eng, eng.layers.full, dt, fullOwnsCues);
      fireSlotCues(eng, eng.layers.base, dt, !fullOwnsCues);
      fireSlotCues(eng, eng.layers.upper, dt, !fullOwnsCues);
      if (
        lifecycle === 'dying' &&
        (!eng.layers.full.sourceClip ||
          (eng.layers.full.duration > 0 && eng.layers.full.time >= eng.layers.full.duration))
      ) {
        eng.mixer.update(pendingAnimDt);
        pendingAnimDt = 0;
        enterDead();
      }
    },
    onCue(name, cb) {
      let set = eng.listeners.get(name);
      if (!set) {
        set = new Set();
        eng.listeners.set(name, set);
      }
      set.add(cb);
      return () => {
        set.delete(cb);
      };
    },
    dispose() {
      lifecycle = 'disposed';
      if (actorDisposed) return;
      actorDisposed = true;
      equipGen.invalidateAll();
      damageGen.invalidateAll();
      for (const ch of equipped.values()) ch.dispose();
      equipped.clear();
      for (const name of ACTOR_LAYERS) clearLayerSlot(eng.layers[name]);
      eng.clipCache.clear();
      eng.mixer.stopAllAction();
      services.retireOwner(eng.cueOwner);
      disposeClonedSkeletons(root);
      services.templates.release(activeTemplate);
      root.removeFromParent();
      eng.listeners.clear();
      onDispose();
    },
  };
  return actor;
}
