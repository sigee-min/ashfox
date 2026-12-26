import { isTravelCurve, type TravelCurve } from '../../language/motion';
import { createTravelScratch, localDelta } from './travel';
import * as THREE from 'three';
import { alignWeaponGripToMount, createOffhandIk } from './armIk';
import {
  AshfoxEquipError,
  alignEquipNodeToMount,
  isArmorEquippedEntry,
  readAshfoxArmorMeta,
  readAshfoxRigMeta,
  validateEquipBinding,
} from './armor';
import { placementPhase, type AshfoxInstance } from './assets';
import { animationActions, applyAshfoxLoop, isAshfoxLoopClip } from './glbPrepare';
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

const ACTOR_LAYERS: readonly AshfoxActorLayer[] = ['base', 'upper', 'full'];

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

type BoundCue = AshfoxCueRecord & { readonly target?: THREE.Object3D };

interface LayerSlot {
  travel?: AshfoxPlayOptions['travel'];
  curve?: TravelCurve;
  rate: number;
  readonly layer: AshfoxActorLayer;
  clipName: string | null;
  sourceClip: THREE.AnimationClip | null;
  action: THREE.AnimationAction | null;
  slotIndex: 0 | 1;
  outgoingName: string | null;
  outgoingAction: THREE.AnimationAction | null;
  cues: readonly BoundCue[];
  time: number;
  duration: number;
  cycle: number;
  loop: boolean;
  timeScale: number;
  purpose: AshfoxActorMotionPurpose | undefined;
  ownsCues: boolean;
  readonly open: Map<string, BoundCue>;
  generation: number;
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
}

interface SkeletonMasks {
  readonly targets: Map<string, string>;
  readonly all: Map<string, THREE.Object3D>;
  readonly base: Set<string>;
  readonly upper: Set<string>;
}

interface LayerEngine {
  readonly travelScratch: ReturnType<typeof createTravelScratch>;
  readonly root: THREE.Object3D;
  readonly services: AshfoxServices;
  readonly listeners: Map<string, Set<AshfoxCueCallback>>;
  readonly clipCache: Map<string, THREE.AnimationClip>;
  readonly layers: Record<AshfoxActorLayer, LayerSlot>;
  readonly vPos: THREE.Vector3;
  readonly vDir: THREE.Vector3;
  anchors: Record<string, THREE.Object3D>;
  skeletonMasks: SkeletonMasks;
  offhand: ReturnType<typeof createOffhandIk>;
  mixer: THREE.AnimationMixer;
  cueOwner: object;
  generation: number;
  actorTime: number;
  pendingAnimDt: number;
  readonly equipped: Map<string, AshfoxActor>;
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
  rate: 1,
  purpose: undefined,
  ownsCues: false,
  open: new Map(),
  generation: 0,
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
});

const clearLayerSlot = (eng: LayerEngine, slot: LayerSlot): void => {
  interrupt(eng, slot);
  slot.action?.stop();
  slot.action?.setEffectiveWeight(0);
  slot.outgoingAction?.stop();
  slot.outgoingAction?.setEffectiveWeight(0);
  slot.clipName = null;
  slot.sourceClip = null;
  slot.travel = undefined;
  slot.curve = undefined;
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

const buildSkeletonMasks = (root: THREE.Object3D): SkeletonMasks => {
  const targets = new Map<string, string>();
  const all = new Map<string, THREE.Object3D>();
  const base = new Set<string>();
  const upper = new Set<string>();
  root.traverse((node) => {
    const { ashfox, ashfoxTags, ashfoxId } = node.userData;
    const expression = ashfoxTags?.includes('expression-variant');
    const id = ashfox?.id ?? (expression ? ashfoxId : undefined);
    if (!id) return;
    const target = node.name || node.uuid;
    if (all.has(id) || targets.has(target))
      throw new Error(
        `Ambiguous animation target "${target}" for joint "${id}" on "${root.name}".`,
      );
    targets.set(target, id);
    all.set(id, node);
    if (expression || ashfox.layer === 'upper') upper.add(id);
    else if (ashfox.layer === 'base') base.add(id);
  });
  return { targets, all, base, upper };
};

const bindActorSkeleton = (
  root: THREE.Object3D,
  hooks?: AshfoxHooksDoc,
  equipped?: ReadonlyMap<string, AshfoxActor>,
) => {
  const anchors = collectAnchors(root, hooks);
  const offhand = createOffhandIk(anchors);
  for (const [socket, child] of equipped ?? []) if (anchors[socket]) offhand.bind(socket, child);
  return { anchors, offhand, skeletonMasks: buildSkeletonMasks(root) };
};

const resolveValidatedMask = (
  layer: AshfoxActorLayer,
  explicitMask: readonly string[] | undefined,
  masks: SkeletonMasks,
): Pick<ReadonlySet<string>, 'has' | 'size'> => {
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
  mask: Pick<ReadonlySet<string>, 'has' | 'size'>,
  targets: ReadonlyMap<string, string>,
  hasExplicitMask: boolean,
): void => {
  if (clip.tracks.length === 0 || (layer === 'full' && !hasExplicitMask && mask.size === 0)) return;
  for (let i = 0; i < clip.tracks.length; i += 1) {
    const target = THREE.PropertyBinding.parseTrackName(clip.tracks[i]!.name).nodeName;
    const joint = targets.get(target);
    if (!joint || !mask.has(joint)) {
      throw new AshfoxActorLayerError(
        'layer.channel-outside-mask',
        `Clip "${clip.name}" animates joint "${joint ?? target}" outside layer "${layer}" mask.`,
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

const bindCues = (clip: THREE.AnimationClip, eng: LayerEngine): readonly BoundCue[] => {
  const raw = (clip.userData as { ashfoxCues?: AshfoxCueRecord[] } | undefined)?.ashfoxCues;
  if (!raw) return [];
  return raw.map((cue) => {
    const { anchor, name } = cue;
    if (anchor === undefined) return cue;
    const joint = eng.skeletonMasks.all.get(anchor);
    const hook = eng.anchors[anchor];
    if (Boolean(joint) === Boolean(hook))
      throw new Error(
        `Clip "${clip.name}" cue "${name}" has ${joint ? 'ambiguous' : 'missing'} target "${anchor}".`,
      );
    return { ...cue, target: joint ?? hook };
  });
};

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

const advanceLayerFade = (eng: LayerEngine, slot: LayerSlot, dt: number): void => {
  if (slot.weightDuration > 0 && slot.weightElapsed < slot.weightDuration) {
    slot.weightElapsed = Math.min(slot.weightDuration, slot.weightElapsed + dt);
    const t = slot.weightElapsed / slot.weightDuration;
    slot.weight = slot.weightFrom + (slot.weightTo - slot.weightFrom) * t;
    slot.outScale = slot.outScaleFrom + (slot.weightTo - slot.outScaleFrom) * t;
    if (slot.weightElapsed >= slot.weightDuration) {
      slot.weight = slot.weightTo;
      slot.outScale = slot.weightTo;
      slot.weightDuration = 0;
      if (slot.stopWhenWeightZero && slot.weight === 0) clearLayerSlot(eng, slot);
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
  duration: number,
): THREE.AnimationClip => {
  const key = `${clip.name}\0${layer}\0${slotIndex}`;
  let cached = eng.clipCache.get(key);
  if (!cached) {
    cached = new THREE.AnimationClip(key, duration, clip.tracks);
    cached.userData = clip.userData;
    eng.clipCache.set(key, cached);
  }
  return cached;
};

const applyPose = (eng: LayerEngine): void => {
  eng.mixer.update(eng.pendingAnimDt);
  eng.pendingAnimDt = 0;
};

const emitEngineCue = (
  eng: LayerEngine,
  cue: BoundCue,
  slot?: LayerSlot,
  cycle = 0,
  reason?: AshfoxCueEvent['reason'],
): void => {
  if (slot && cue.edge === 'open') slot.open.set(cue.eventId, cue);
  if (slot && cue.edge === 'close') slot.open.delete(cue.eventId);
  if (cue.target && eng.pendingAnimDt > 0) {
    applyPose(eng);
    eng.offhand.apply(eng.root, eng.equipped);
  }
  const anchorObj = cue.target ?? eng.root;
  if (cue.kind === 'vfx') {
    void eng.services.spawnVfx(cue.name, anchorObj, eng.cueOwner);
  }
  if (cue.kind === 'sound') {
    void eng.services.playSound(cue.name, anchorObj, eng.cueOwner);
  }
  anchorObj.updateWorldMatrix(true, false);
  anchorObj.getWorldPosition(eng.vPos);
  anchorObj.getWorldDirection(eng.vDir);
  const ev: AshfoxCueEvent = {
    name: cue.name,
    semantic: cue.semantic,
    foot: cue.foot,
    kind: cue.kind,
    time: slot ? cue.phase * slot.duration : eng.actorTime,
    layer: slot?.layer ?? 'full',
    eventId: cue.eventId,
    instance: eng.root.uuid,
    generation: slot?.generation ?? eng.generation,
    cue: slot?.sourceClip ? { clip: slot.sourceClip.name, cycle, edge: cue.edge } : undefined,
    reason,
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

const activeAt = (slot: LayerSlot, phase: number) => {
  const active = new Map<string, BoundCue>();
  for (const cue of slot.cues) {
    if (cue.phase > phase) break;
    if (cue.edge === 'open') active.set(cue.eventId, cue);
    if (cue.edge === 'close') active.delete(cue.eventId);
  }
  return active;
};

const reconcile = (
  eng: LayerEngine,
  slot: LayerSlot,
  cycle: number,
  phase: number,
  reason: 'seek' | 'interrupt',
) => {
  const after = reason === 'seek' ? activeAt(slot, phase) : undefined;
  slot.ownsCues = reason === 'seek';
  for (const [id, cue] of slot.open)
    if (cycle !== slot.cycle || !after?.has(id))
      emitEngineCue(eng, { ...cue, edge: 'close', phase }, slot, slot.cycle, reason);
  if (!after) return;
  for (const [id, cue] of after)
    if (!slot.open.has(id)) emitEngineCue(eng, { ...cue, phase }, slot, cycle, reason);
};

const interrupt = (eng: LayerEngine, slot: LayerSlot) => {
  if (slot.ownsCues) reconcile(eng, slot, slot.cycle, slot.time / slot.duration, 'interrupt');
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

const canUpdateActor = (
  eng: LayerEngine,
  lifecycle: AshfoxActorLifecycleState,
  deathTimer: number,
  dt: number,
): boolean => {
  if (!Number.isFinite(dt) || dt <= 0) return false;
  if (lifecycle === 'dead' || lifecycle === 'despawning') return Number.isFinite(deathTimer + dt);
  return (
    Number.isFinite(eng.actorTime + dt) &&
    Number.isFinite(eng.pendingAnimDt + dt) &&
    canAdvanceSlot(eng.layers.full, dt) &&
    canAdvanceSlot(eng.layers.base, dt) &&
    canAdvanceSlot(eng.layers.upper, dt)
  );
};

function syncTravelClock(eng: LayerEngine, slot: LayerSlot, dt: number) {
  if (
    slot.travel?.mode !== 'host' ||
    !slot.travel.distanceMeters ||
    !slot.curve?.speed ||
    !slot.action
  )
    return;
  let rate = slot.timeScale;
  if (ownsLayer(eng, slot) && slot.weight > 0) {
    const distance = slot.travel.distanceMeters();
    rate = distance / (slot.curve.speed * dt);
    if (
      !Number.isFinite(rate) ||
      rate < 0 ||
      !computeLoopAdvance(slot.time, dt * rate, slot.duration, slot.cycle)
    )
      throw new RangeError('Invalid host distance');
  }
  if (rate !== slot.rate) {
    if (eng.pendingAnimDt > 0) applyPose(eng);
    slot.action.setEffectiveTimeScale(rate);
    slot.rate = rate;
  }
}

function advanceLayers(eng: LayerEngine, dt: number) {
  for (const layer of ACTOR_LAYERS) advanceLayerFade(eng, eng.layers[layer], dt);
  syncAllLayerWeights(eng);
  syncTravelClock(eng, eng.layers.full, dt);
  syncTravelClock(eng, eng.layers.base, dt);
}

const fireSlotCues = (eng: LayerEngine, slot: LayerSlot, dt: number, allowEmit: boolean): void => {
  if (!slot.sourceClip) return;
  const { duration, cycle, time, generation } = slot;
  const delta = dt * slot.rate;
  const next =
    slot.loop && duration > 0
      ? computeLoopAdvance(time, delta, duration, cycle)
      : { wraps: 0, nextLocal: Math.min(time + delta, duration) };
  if (!next) return;
  const last = cycle + next.wraps;
  if (!allowEmit) interrupt(eng, slot);
  else if (!slot.ownsCues) reconcile(eng, slot, cycle, time / duration, 'seek');
  if (allowEmit && slot.cues.length) {
    emitRange(eng, slot, cycle, last, time / duration, next.nextLocal / duration);
    if (!slot.sourceClip || slot.generation !== generation) return;
  }
  slot.time = next.nextLocal;
  slot.cycle = last;
  if (
    allowEmit &&
    slot.weight > 0 &&
    slot.travel?.mode === 'extract' &&
    slot.curve &&
    slot.generation === generation &&
    ownsLayer(eng, slot) &&
    (next.wraps || time !== slot.time)
  ) {
    slot.travel.consume(
      localDelta(slot.curve, time / duration, next.wraps, slot.time / duration, eng.travelScratch),
    );
  }
};

const emitRange = (
  eng: LayerEngine,
  slot: LayerSlot,
  cycle: number,
  last: number,
  from: number,
  to: number,
) => {
  const { generation } = slot;
  for (let k = cycle; k <= last; k++) {
    for (const cue of slot.cues) {
      if (k === cycle && cue.phase <= from) continue;
      if (k === last && cue.phase > to) break;
      slot.time = cue.phase * slot.duration;
      slot.cycle = k;
      emitEngineCue(eng, cue, slot, k);
      if (!slot.ownsCues || slot.generation !== generation) return;
    }
  }
};

const ownsLayer = (eng: LayerEngine, slot: LayerSlot) => {
  const full = eng.layers.full;
  return (slot === full) === (full.action !== null && full.weight > 0);
};

const seekLayer = (eng: LayerEngine, slot: LayerSlot, seconds: number) => {
  assertFiniteNonNegative(seconds, 'layer.invalid-duration', 'seek', slot.layer);
  if (!slot.action || slot.duration <= 0) return;
  const cycle = slot.loop ? Math.floor(seconds / slot.duration) : 0;
  if (!Number.isSafeInteger(cycle)) throw new RangeError('Seek cycle overflow');
  const time = slot.loop ? seconds - cycle * slot.duration : Math.min(seconds, slot.duration);
  if (eng.pendingAnimDt > 0) applyPose(eng);
  slot.action.time = time;
  slot.action.paused = false;
  eng.mixer.update(0);
  if (ownsLayer(eng, slot)) reconcile(eng, slot, cycle, time / slot.duration, 'seek');
  else interrupt(eng, slot);
  slot.time = time;
  slot.cycle = cycle;
};

const transitionLayer = (name: string, transitionDuration: number) => {
  const layer = assertLayerName(name);
  assertFiniteNonNegative(
    transitionDuration,
    'layer.invalid-duration',
    'transitionDuration',
    layer,
  );
  return layer;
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
  const transitionDuration = opts?.transitionDuration ?? 0;
  const layer = transitionLayer(opts?.layer ?? 'full', transitionDuration);
  const timeScale = opts?.timeScale ?? 1;
  const weight = opts?.weight ?? 1;
  if (!Number.isFinite(timeScale) || timeScale <= 0) {
    throw new AshfoxActorLayerError(
      'layer.invalid-time-scale',
      `Malformed timeScale (${timeScale}) on layer "${layer}".`,
      layer,
    );
  }
  assertValidWeight(weight, layer);
  const resolvedMask = resolveValidatedMask(layer, opts?.mask, masks);
  validateTrackTargets(clip, layer, resolvedMask, masks.targets, opts?.mask !== undefined);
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

const isStride = (purpose?: AshfoxActorMotionPurpose) =>
  purpose === 'stride' || purpose === 'symmetric_stride';

function collapseAction(actions: ReadonlyMap<string, THREE.AnimationClip>) {
  const candidates = [...actions].filter(([, clip]) => readClipPurpose(clip) === 'collapse');
  if (new Set(candidates.map(([, clip]) => clip)).size > 1)
    throw new Error('Specify a collapse action');
  return candidates[0]?.[0];
}

function requiredAction(
  actions: ReadonlyMap<string, THREE.AnimationClip>,
  name: string,
  id: string,
  layer: AshfoxActorLayer = 'full',
) {
  const clip = actions.get(name);
  if (!clip)
    throw new AshfoxActorLayerError(
      'layer.missing-clip',
      `Missing animation action "${name}" on actor "${id}".`,
      layer,
    );
  return clip;
}

const startEngineClip = (
  eng: LayerEngine,
  clip: THREE.AnimationClip,
  actionName: string,
  opts?: AshfoxPlayOptions,
): THREE.AnimationAction => {
  const { layer, transitionDuration, timeScale, weight } = validatePlayInputs(
    clip,
    opts,
    eng.skeletonMasks,
  );
  const slot = eng.layers[layer];
  const cues = bindCues(clip, eng);
  const loop = opts?.loop ?? isAshfoxLoopClip(clip);
  const purpose = readClipPurpose(clip, opts?.purpose);
  // glTF samples are float32. Keep seam cues and the mixer on the authored clock.
  const duration = Number(clip.userData.ashfoxDurationSeconds ?? clip.duration);
  if (cues.length && (!Number.isFinite(duration) || duration <= 0))
    throw new AshfoxActorLayerError(
      'layer.invalid-duration',
      'Cue timelines require positive duration.',
      layer,
    );
  const curve: unknown = clip.userData.ashfoxTravel;
  if (curve !== undefined && !isTravelCurve(curve, duration))
    throw new RangeError('Invalid travel curve');
  if (opts?.travel && (layer === 'upper' || !curve))
    throw new RangeError(
      'Travel requires a locomotion owner with resolved contacts or authored displacement',
    );
  const phaseMatch =
    layer !== 'upper' &&
    opts?.phaseMatch !== false &&
    slot.action !== null &&
    slot.loop &&
    loop &&
    slot.duration > 0 &&
    duration > 0 &&
    !slot.stopWhenWeightZero &&
    isStride(slot.purpose) &&
    isStride(purpose);
  const nextTime = phaseMatch ? (slot.time / slot.duration) * duration : 0;
  if (eng.pendingAnimDt > 0) applyPose(eng);
  interrupt(eng, slot);
  prepareSlotTransition(slot, transitionDuration);
  const action = eng.mixer.clipAction(getCachedClip(eng, clip, layer, slot.slotIndex, duration));
  applyAshfoxLoop(action, loop);
  action.reset();
  action.setEffectiveTimeScale(timeScale);
  action.time = nextTime;
  action.play();
  slot.clipName = actionName;
  slot.sourceClip = clip;
  slot.action = action;
  slot.cues = cues;
  slot.time = nextTime;
  slot.duration = Math.max(duration, 0);
  slot.cycle = 0;
  slot.loop = loop;
  slot.timeScale = slot.rate = timeScale;
  slot.curve = curve;
  slot.travel = opts?.travel;
  slot.purpose = purpose;
  slot.generation = ++eng.generation;

  slot.weight = weight;
  slot.weightFrom = weight;
  slot.weightTo = weight;
  slot.outScale = 1;
  slot.outScaleFrom = 1;
  slot.weightElapsed = 0;
  slot.weightDuration = 0;
  slot.stopWhenWeightZero = false;
  syncAllLayerWeights(eng);
  if (ownsLayer(eng, slot)) {
    if (layer === 'full') {
      interrupt(eng, eng.layers.base);
      interrupt(eng, eng.layers.upper);
    }
    if (phaseMatch) reconcile(eng, slot, 0, nextTime / duration, 'seek');
    else {
      slot.ownsCues = true;
      emitRange(eng, slot, 0, 0, -1, 0);
    }
  }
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
    ...(slot.curve && { travel: slot.curve }),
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
  const eng: LayerEngine = {
    travelScratch: createTravelScratch(),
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
    ...bindActorSkeleton(root, hooks),
    mixer: new THREE.AnimationMixer(root),
    cueOwner: {},
    generation: 0,
    actorTime: 0,
    pendingAnimDt: 0,
    equipped: new Map(),
  };
  let hostRig: AshfoxRigMeta | undefined = readAshfoxRigMeta(root, asset.rig);
  const { equipped } = eng;
  const equipGen = createGenerationTracker();
  const damageGen = createGenerationTracker();
  let armorUnequipSeq = 0;
  let currentDamageState: AshfoxDamageStateKind =
    hooks?.damageState?.state ?? asset.damageState?.state ?? 'intact';
  let activeAssetId = id;
  let activeTemplate = instance.template;
  let actions = animationActions(activeTemplate.animations);
  let furniture = structurePlayback(root, activeTemplate.animations);
  let actorDisposed = false;
  let lifecycle: AshfoxActorLifecycleState = 'alive';
  let deathOpts: AshfoxDeathOptions | undefined;
  let deathTimer = 0;
  let deathBaseY = 0;
  let despawnDone = false;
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
    eng.pendingAnimDt = 0;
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

  const validateChild = (socket: string, child: AshfoxActor): THREE.Object3D => {
    eng.offhand.bind(socket, child);
    return validateEquipBinding(
      eng.anchors,
      hostRig,
      socket,
      readAshfoxArmorMeta(child.root, undefined, socket) ?? child.armor,
    );
  };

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
    if (!equipped.has(socket)) return;
    commitEquippedChild(socket, eng.anchors[socket]!, null);
    eng.offhand.apply(root, equipped);
  };

  const commitDamageTemplate = (
    next: AshfoxInstance,
    target: AshfoxManifestAsset,
    bindings: ReturnType<typeof bindActorSkeleton>,
  ): void => {
    for (const name of ACTOR_LAYERS) clearLayerSlot(eng, eng.layers[name]);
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
    actions = animationActions(activeTemplate.animations);
    furniture = structurePlayback(root, activeTemplate.animations);
    eng.mixer = new THREE.AnimationMixer(root);
    Object.assign(eng, bindings);
    eng.pendingAnimDt = 0;
    animFrame = 0;
    lod = buildLodGroup(root);
    holdLodForLayers();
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
    eng.offhand.apply(root, equipped);
    bumpMotionEpoch(root);
  };

  const { colliders } = asset;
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
        let bindings: ReturnType<typeof bindActorSkeleton>;
        try {
          bindings = bindActorSkeleton(next.root, hooks, equipped);
        } catch (err) {
          services.templates.release(next.template);
          throw err;
        }
        commitDamageTemplate(next, target, bindings);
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
      emitEngineCue(eng, {
        kind: 'event',
        eventId: 'damage_state',
        semantic: 'event',
        phase: 0,
        edge: 'point',
        name: 'damage_state',
        payload: { state: nextState },
      });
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
        commitEquippedChild(socket, validateChild(socket, child), child);
      } catch (err) {
        child.dispose();
        throw err;
      }
      eng.offhand.apply(root, equipped);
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
      const staged: {
        socket: string;
        mount: THREE.Object3D;
        child: AshfoxActor | null;
      }[] = [];
      try {
        for (const [socket, assetId] of entries) {
          if (assetId === null) {
            staged.push({
              socket,
              mount: resolveSocketMount(eng.anchors, socket),
              child: null,
            });
            continue;
          }
          const child = await spawnChild(assetId);
          staged.push({ socket, mount: eng.anchors[socket]!, child });
          assertNotDisposed(socket);
          if (!isSetCurrent()) {
            for (const item of staged) item.child?.dispose();
            return {};
          }
        }
        assertNotDisposed(lead);
        if (!isSetCurrent()) {
          for (const item of staged) item.child?.dispose();
          return {};
        }
        for (const item of staged) {
          item.mount = item.child
            ? validateChild(item.socket, item.child)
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
      eng.offhand.apply(root, equipped);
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
        commitEquippedChild(socket, eng.anchors[socket]!, null);
        removed = true;
      }
      if (removed) eng.offhand.apply(root, equipped);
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
      const clip = requiredAction(actions, clipName, id, playOpts?.layer);
      const action = startEngineClip(eng, clip, clipName, playOpts);
      holdLodForLayers();
      return action;
    },
    setLayerWeight(layer, weight, transitionDuration = 0) {
      const validLayer = transitionLayer(layer, transitionDuration);
      assertValidWeight(weight, validLayer);
      setWeightTarget(eng.layers[validLayer], weight, transitionDuration, false);
      syncAllLayerWeights(eng);
    },
    stopLayer(layer, transitionDuration = 0) {
      const validLayer = transitionLayer(layer, transitionDuration);
      const slot = eng.layers[validLayer];
      if (transitionDuration === 0) clearLayerSlot(eng, slot);
      else setWeightTarget(slot, 0, transitionDuration, true);
      syncAllLayerWeights(eng);
      holdLodForLayers();
      bumpMotionEpoch(root);
    },
    seekLayer: (layer, seconds) => seekLayer(eng, eng.layers[assertLayerName(layer)], seconds),
    getLayerState: (layer) => readEngineLayerState(eng, assertLayerName(layer)),
    die(clipName, opts) {
      if (lifecycle !== 'alive') return null;
      const name = clipName ?? collapseAction(actions);
      const clip = name && requiredAction(actions, name, id);
      lifecycle = 'dying';
      deathOpts = opts;
      deathTimer = 0;
      deathBaseY = root.position.y;
      despawnDone = false;
      services.retireOwner(eng.cueOwner);
      eng.cueOwner = {};
      clearLayerSlot(eng, eng.layers.base);
      clearLayerSlot(eng, eng.layers.upper);
      if (!clip) {
        clearLayerSlot(eng, eng.layers.full);
        enterDead();
        return null;
      }
      const action = startEngineClip(eng, clip, name!, {
        layer: 'full',
        loop: false,
        timeScale: 1,
      });
      holdLodForLayers();
      return action;
    },
    stop() {
      furniture?.(null);
      furniture = undefined;
      for (const name of ACTOR_LAYERS) clearLayerSlot(eng, eng.layers[name]);
      eng.pendingAnimDt = 0;
      animFrame = 0;
      if (lifecycle === 'alive') holdPosedLod(lod, false);
      bumpMotionEpoch(root);
    },
    update(dt, cameraOrPos) {
      if (actorDisposed || !canUpdateActor(eng, lifecycle, deathTimer, dt)) return;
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
      advanceLayers(eng, dt);
      const interval = animLodInterval(root, eye);
      eng.pendingAnimDt += dt;
      if (interval > 0 && animFrame % interval === 0) applyPose(eng);
      eng.offhand.apply(root, equipped);
      animFrame += 1;
      const fullOwnsCues = ownsLayer(eng, eng.layers.full);
      fireSlotCues(eng, eng.layers.full, dt, fullOwnsCues);
      fireSlotCues(eng, eng.layers.base, dt, !fullOwnsCues);
      fireSlotCues(eng, eng.layers.upper, dt, !fullOwnsCues);
      if (
        lifecycle === 'dying' &&
        (!eng.layers.full.sourceClip ||
          (eng.layers.full.duration > 0 && eng.layers.full.time >= eng.layers.full.duration))
      ) {
        applyPose(eng);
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
      for (const name of ACTOR_LAYERS) clearLayerSlot(eng, eng.layers[name]);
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
