import type { ModelStates } from '../../spec/gameNested';
import { validModelStates } from '../../spec/gameManifest';
import {
  gripActive,
  selectPoseOwner,
  type PoseOwner,
  type PoseMask,
} from '../../language/poseBindings';
import { createActorPose, actorAllows } from './actorPose';
import { isTravelCurve, type TravelCurve } from '../../language/motion';
import { createTravelScratch, localDelta } from './travel';
import * as THREE from 'three';
import { createOffhandIk } from './armIk';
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
import type { ActorServices } from './gameplay/feedback';
import type { AshfoxServices } from './vfx';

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
  owner?: PoseOwner;
  revision: number;
  previous: number;
  previousCycle: number;
  span: number;
  cursor: number;
  edgeCycle: number;
  queued: boolean;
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
  openCycle: number;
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
  outgoingTime: number;
  outStartWeight: number;
  outScale: number;
  outScaleFrom: number;
  stopWhenWeightZero: boolean;
}

// A partial override owns only the bound properties of the playing clips.
function actorTrackSelection() {
  const cache = new WeakMap<THREE.AnimationClip, Set<string>>();
  const read = (action: THREE.AnimationAction | null) => {
    if (!action) return;
    const clip = action.getClip();
    let keys = cache.get(clip);
    if (!keys) {
      keys = new Set(clip.tracks.map((t) => t.name));
      cache.set(clip, keys);
    }
    return keys;
  };
  let active: Set<string> | undefined, outgoing: Set<string> | undefined;
  return {
    sync(slot: LayerSlot) {
      active = read(slot.action);
      outgoing = read(slot.outgoingAction);
    },
    has(key: string) {
      return active?.has(key) || outgoing?.has(key);
    },
  };
}

function actorMaskSampler(mask: PoseMask, all: Map<string, THREE.Object3D>) {
  const tracks = actorTrackSelection();
  const root = new THREE.Group(),
    q = new THREE.Quaternion(),
    v = new THREE.Vector3();
  const joints = mask.joints.map((id) => {
    const node = all.get(id)!;
    const sample = new THREE.Object3D();
    sample.position.copy(node.position);
    sample.quaternion.copy(node.quaternion);
    sample.scale.copy(node.scale);
    sample.name = node.name || node.uuid;
    root.add(sample);
    return {
      node,
      sample,
      rest: sample.clone(false),
      saved: sample.clone(false),
      position: sample.name + '.position',
      rotation: sample.name + '.quaternion',
      scale: sample.name + '.scale',
    };
  });
  let applied = false;
  const transfer = (to: THREE.Object3D, from: THREE.Object3D) => {
    to.position.copy(from.position);
    to.quaternion.copy(from.quaternion);
    to.scale.copy(from.scale);
  };
  return {
    root,
    restore() {
      if (!applied) return;
      for (const j of joints) transfer(j.node, j.saved);
      applied = false;
    },
    apply(weight: number, slot: LayerSlot) {
      if (!weight) return;
      tracks.sync(slot);
      for (const j of joints) {
        const { node, sample, rest, saved } = j;
        transfer(saved, node);
        if (mask.mode === 'override') {
          if (tracks.has(j.position)) node.position.lerp(sample.position, weight);
          if (tracks.has(j.scale)) node.scale.lerp(sample.scale, weight);
          if (tracks.has(j.rotation)) node.quaternion.slerp(sample.quaternion, weight);
        } else {
          node.position.addScaledVector(v.subVectors(sample.position, rest.position), weight);
          node.scale.addScaledVector(v.subVectors(sample.scale, rest.scale), weight);
          q.copy(rest.quaternion).invert().multiply(sample.quaternion);
          node.quaternion.multiply(q.slerp(actorDeltaIdentity, 1 - weight)).normalize();
        }
      }
      applied = true;
    },
  };
}
const actorDeltaIdentity = new THREE.Quaternion();
interface SkeletonMasks {
  readonly targets: Map<string, string>;
  readonly all: Map<string, THREE.Object3D>;
  readonly masks: Map<
    string,
    PoseMask & { members: Set<string>; sampler?: ReturnType<typeof actorMaskSampler> }
  >;
}

/** Gameplay borrows the existing mixer, joints and equipment bindings. */
export const actorEngines = new WeakMap<AshfoxActor, LayerEngine>();
/** Both the world and equipped subtrees leave fixed clocks to the simulation. */
export function updateUnmanagedActor(actor: AshfoxActor, dt: number, eye?: THREE.Vector3) {
  if (!actorEngines.get(actor)?.fixed) actor.update(dt, eye);
}
function releaseEquipment(child: AshfoxActor) {
  if (!actorEngines.get(child)?.fixed) child.dispose();
}
type PaintTrack = { mask: number; value: number; track: THREE.KeyframeTrack };
const paintTracks = new WeakMap<THREE.AnimationClip, PaintTrack[]>();
export function bindPaintTracks(root: THREE.Object3D, clips: readonly THREE.AnimationClip[]) {
  const targets = new Map<string, { mask: number; value: number }>();
  const meshes: THREE.Mesh[] = [];
  root.traverse((node) => {
    if (node.userData.ashfoxPatch) targets.set(node.name, node.userData.ashfoxPatch);
    if (node instanceof THREE.Mesh) meshes.push(node);
  });
  if (!targets.size) return;
  for (const clip of clips) {
    if (paintTracks.has(clip)) continue;
    const tracks: PaintTrack[] = [];
    for (const track of clip.tracks) {
      const target = targets.get(THREE.PropertyBinding.parseTrackName(track.name).nodeName);
      if (target) tracks.push({ ...target, track });
    }
    paintTracks.set(clip, tracks);
  }
  return meshes;
}
function selectPaint(slot: Pick<LayerSlot, 'sourceClip' | 'time'> | undefined, word: number) {
  if (!slot?.sourceClip) return word;
  const tracks = paintTracks.get(slot.sourceClip);
  if (!tracks) return word;
  for (const { track, mask, value } of tracks) {
    let index = 0;
    while (index + 1 < track.times.length && track.times[index + 1]! <= Math.fround(slot.time))
      index++;
    if (track.values[index * 3] === 1) word = (word & ~mask) | value;
  }
  return word >>> 0;
}
export function previewPaint(root: THREE.Object3D, clips: readonly THREE.AnimationClip[]) {
  const meshes = bindPaintTracks(root, clips);
  return (sourceClip: THREE.AnimationClip | null, time: number) => {
    if (!meshes) return;
    const word = selectPaint({ sourceClip, time }, 0);
    for (const mesh of meshes) mesh.userData.ashfoxChoice = word;
  };
}
export function paintWord(slot: LayerSlot, ambient?: LayerSlot) {
  return selectPaint(slot, selectPaint(ambient, 0));
}
export function ambientLayer(actions: ReadonlyMap<string, THREE.AnimationClip>, seed: number) {
  const clip = actions.get('ambient');
  if (!clip?.duration || !paintTracks.get(clip)?.length) return;
  const offset = ((Math.imul(seed, 0x9e3779b1) >>> 0) / 2 ** 32) * clip.duration;
  return Object.assign(createLayerSlot('full'), {
    clipName: clip.name,
    sourceClip: clip,
    time: offset,
    offset,
    duration: clip.duration,
    loop: isAshfoxLoopClip(clip),
    timeScale: 1,
  });
}
function bindActorActions(eng: LayerEngine, clips: readonly THREE.AnimationClip[]) {
  const actions = animationActions(clips);
  eng.paint = bindPaintTracks(eng.root, clips);
  eng.ambient = ambientLayer(actions, eng.root.id);
  if (eng.paint) {
    const word = selectPaint(eng.ambient, 0);
    for (const mesh of eng.paint) mesh.userData.ashfoxChoice = word;
  }
  return actions;
}

interface LayerEngine {
  paint?: THREE.Mesh[];
  ambient?: ReturnType<typeof ambientLayer>;
  fixed?: () => void;
  readonly travelScratch: ReturnType<typeof createTravelScratch>;
  readonly root: THREE.Object3D;
  readonly services: ActorServices;
  readonly listeners: Map<string, Set<AshfoxCueCallback>>;
  readonly clipCache: Map<string, THREE.AnimationClip>;
  readonly layers: Record<string, LayerSlot> & { full: LayerSlot };
  readonly order: readonly string[];
  readonly vPos: THREE.Vector3;
  readonly vDir: THREE.Vector3;
  anchors: Record<string, THREE.Object3D>;
  skeletonMasks: SkeletonMasks;
  offhand: ReturnType<typeof createOffhandIk>;
  mixer: THREE.AnimationMixer;
  cueOwner: object;
  generation: number;
  actorTime: number;
  gripRequested: boolean;
  pose: ReturnType<typeof createActorPose>;
  readonly equipped: Map<string, AshfoxActor>;
}

const createLayerSlot = (layer: AshfoxActorLayer): LayerSlot => ({
  layer,
  owner: undefined,
  travel: undefined,
  curve: undefined,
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
  revision: 0,
  previous: 0,
  previousCycle: 0,
  span: 0,
  cursor: 0,
  edgeCycle: 0,
  queued: false,
  purpose: undefined,
  ownsCues: false,
  openCycle: 0,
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
  outgoingTime: 0,
  outStartWeight: 0,
  outScale: 0,
  outScaleFrom: 0,
  stopWhenWeightZero: false,
});

const clearLayerSlot = (eng: LayerEngine, slot: LayerSlot): void => {
  const revision = slot.revision + 1;
  interrupt(eng, slot);
  if (revision !== slot.revision) return;
  restoreActorLayers(eng);
  slot.action?.stop().setEffectiveWeight(0);
  slot.outgoingAction?.stop().setEffectiveWeight(0);
  Object.assign(slot, createLayerSlot(slot.layer), { revision });
};

function clearActorLayers(eng: LayerEngine) {
  restoreActorLayers(eng);
  for (const id of eng.order) clearLayerSlot(eng, eng.layers[id]!);
}
const bumpMotionEpoch = (root: THREE.Object3D): void => {
  const ud = root.userData as { __ashfoxMotionEpoch?: number };
  ud.__ashfoxMotionEpoch = (ud.__ashfoxMotionEpoch ?? 0) + 1;
};

const disposeClonedSkeletons = (target: THREE.Object3D): void => {
  target.traverse((obj) => {
    if ((obj as THREE.SkinnedMesh).isSkinnedMesh) (obj as THREE.SkinnedMesh).skeleton?.dispose();
  });
};

function bindPoseMasks(raw: PoseMask[], all: Map<string, THREE.Object3D>) {
  const masks: SkeletonMasks['masks'] = new Map();
  const covered = new Set<string>();
  raw.sort((x, y) => x.priority - y.priority || (x.id < y.id ? -1 : x.id > y.id ? 1 : 0));
  for (const mask of raw) {
    const members = new Set(mask.joints);
    if (
      !mask.id ||
      mask.id === 'full' ||
      masks.has(mask.id) ||
      !Number.isInteger(mask.priority) ||
      !(mask.weight >= 0 && mask.weight <= 1) ||
      !['additive', 'override'].includes(mask.mode)
    )
      throw new Error('Invalid pose mask');
    if (
      !members.size ||
      members.size !== mask.joints.length ||
      mask.joints.some((id) => !all.has(id))
    )
      throw new Error('Unbound pose mask ' + mask.id);
    const ordered = mask.mode === 'additive' || mask.joints.some((id) => covered.has(id));
    masks.set(mask.id, {
      ...mask,
      members,
      sampler: ordered ? actorMaskSampler(mask, all) : undefined,
    });
    for (const id of members) covered.add(id);
  }
  return masks;
}

const buildSkeletonMasks = (root: THREE.Object3D): SkeletonMasks => {
  const targets = new Map<string, string>();
  const all = new Map<string, THREE.Object3D>();
  const raw: PoseMask[] = [];
  root.traverse((node) => {
    const { ashfox, ashfoxPatch } = node.userData;
    const id = ashfoxPatch ? node.parent?.userData.ashfox?.id : ashfox?.id;
    if (!id) return;
    const target = node.name || node.uuid;
    if ((!ashfoxPatch && all.has(id)) || targets.has(target))
      throw new Error(
        `Ambiguous animation target "${target}" for joint "${id}" on "${root.name}".`,
      );
    targets.set(target, id);
    if (!ashfoxPatch) all.set(id, node);
    if (ashfox?.masks) raw.push(...ashfox.masks);
  });
  return { targets, all, masks: bindPoseMasks(raw, all) };
};

const bindActorSkeleton = (
  root: THREE.Object3D,
  hooks?: AshfoxHooksDoc,
  equipped?: ReadonlyMap<string, AshfoxActor>,
) => {
  const anchors = collectAnchors(root, hooks);
  const required =
    root.userData.ashfox?.weapon?.hands === 2 ||
    root.children.some((node) => node.userData.ashfox?.weapon?.hands === 2);
  const offhand = createOffhandIk(
    anchors,
    required,
    (child) => actorEngines.get(child)?.offhand.support,
  );
  for (const [socket, child] of equipped ?? []) if (anchors[socket]) offhand.bind(socket, child);
  const skeletonMasks = buildSkeletonMasks(root);
  const order = [...skeletonMasks.masks.keys(), 'full'];
  const layers: LayerEngine['layers'] = Object.assign(Object.create(null), {
    full: createLayerSlot('full'),
  });
  for (const id of skeletonMasks.masks.keys()) layers[id] = createLayerSlot(id);
  return {
    anchors,
    offhand,
    skeletonMasks,
    order,
    layers,
    pose: createActorPose(skeletonMasks.all),
  };
};

const resolveValidatedMask = (
  layer: AshfoxActorLayer,
  explicitMask: readonly string[] | undefined,
  masks: SkeletonMasks,
): Pick<ReadonlySet<string>, 'has' | 'size'> => {
  const roleSet = layer === 'full' ? masks.all : masks.masks.get(layer)?.members;
  if (!roleSet)
    throw new AshfoxActorLayerError('layer.channel-outside-mask', 'Unknown mask ' + layer, layer);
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

function actorTracks(
  clip: THREE.AnimationClip,
  layer: AshfoxActorLayer,
  masks: SkeletonMasks,
  explicit?: readonly string[],
) {
  const mask = resolveValidatedMask(layer, explicit, masks);
  if (!clip.tracks.length || (layer === 'full' && !explicit && !mask.size)) return clip.tracks;
  const tracks = clip.tracks.filter((track) => {
    const target = THREE.PropertyBinding.parseTrackName(track.name).nodeName;
    const joint = masks.targets.get(target);
    if (!joint)
      throw new AshfoxActorLayerError(
        'layer.unknown-joint',
        'Unknown animation target ' + target,
        layer,
      );
    return mask.has(joint);
  });
  if (!tracks.length)
    throw new AshfoxActorLayerError(
      'layer.channel-outside-mask',
      'No eligible tracks in ' + clip.name,
      layer,
    );
  return tracks;
}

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

const assertLayerName = (eng: LayerEngine, layer: string): AshfoxActorLayer => {
  if (Object.hasOwn(eng.layers, layer)) return layer;
  throw new AshfoxActorLayerError(
    'layer.invalid-layer',
    `Unknown animation layer "${layer}".`,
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
  if (slot.outgoingAction) {
    const out = slot.outgoingAction,
      duration = out.getClip().duration;
    const elapsed = slot.outgoingTime + dt * out.timeScale;
    slot.outgoingTime =
      duration && out.loop === THREE.LoopRepeat ? elapsed % duration : Math.min(duration, elapsed);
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
  for (const mask of eng.skeletonMasks.masks.values()) {
    const slot = eng.layers[mask.id]!;
    const sum = slotIncoming(slot) + slotOutgoing(slot);
    applySlotWeights(slot, mask.sampler && sum ? 1 / sum : mask.weight * (1 - override));
  }
};

const getCachedClip = (
  eng: LayerEngine,
  clip: THREE.AnimationClip,
  layer: AshfoxActorLayer,
  slotIndex: 0 | 1,
  duration: number,
  explicit?: readonly string[],
): THREE.AnimationClip => {
  const key = JSON.stringify([clip.name, layer, slotIndex, explicit]);
  let cached = eng.clipCache.get(key);
  if (!cached) {
    const tracks = actorTracks(clip, layer, eng.skeletonMasks, explicit);
    const paint = paintTracks.get(clip)?.filter(({ track }) => tracks.includes(track));
    const curves = paint?.length ? tracks.filter((t) => !paint.some((p) => p.track === t)) : tracks;
    cached = new THREE.AnimationClip(clip.name, duration, curves);
    if (paint?.length) paintTracks.set(cached, paint);
    cached.userData = clip.userData;
    eng.clipCache.set(key, cached);
  }
  return cached;
};

function poseActorFrame(
  eng: LayerEngine,
  dt: number,
  eye: THREE.Vector3 | undefined,
  animFrame: number,
) {
  const interval = animLodInterval(eng.root, eye);
  if (eng.equipped.size) for (const child of eng.equipped.values()) updateUnmanagedActor(child, dt);
  if (
    (interval > 0 && animFrame % interval === 0) ||
    eng.equipped.size ||
    eng.order.some((layer) => nextEdge(eng.layers[layer]!) !== Infinity)
  )
    applyPose(eng);
}

function restoreActorLayers(eng: LayerEngine) {
  eng.pose.restore();
  for (let i = eng.order.length - 2; i >= 0; i--)
    eng.skeletonMasks.masks.get(eng.order[i]!)!.sampler?.restore();
}
function applyPose(eng: LayerEngine) {
  restoreActorLayers(eng);
  for (const layer of eng.order) {
    const slot = eng.layers[layer]!;
    if (slot.action) {
      slot.action.time = slot.time;
      slot.action.paused = !slot.loop && slot.time === slot.duration;
    }
    if (slot.outgoingAction) slot.outgoingAction.time = slot.outgoingTime;
  }
  eng.mixer.update(0);
  if (eng.paint) {
    let word = selectPaint(eng.ambient, 0);
    for (const layer of eng.order) {
      const slot = eng.layers[layer]!;
      if (slot.action && slot.weight > 0) word = selectPaint(slot, word);
    }
    for (const mesh of eng.paint) mesh.userData.ashfoxChoice = word;
  }
  for (const mask of eng.skeletonMasks.masks.values())
    if (mask.sampler) {
      const slot = eng.layers[mask.id]!;
      mask.sampler.apply(
        (slotIncoming(slot) + slotOutgoing(slot)) * mask.weight * (1 - fullBodyOverride(eng)),
        slot,
      );
    }
  let active = eng.layers.full;
  for (const key of eng.order) {
    const candidate = eng.layers[key]!;
    if (candidate.action && candidate.weight) active = candidate;
  }
  const owner = active.owner;
  const grip =
    eng.gripRequested &&
    eng.equipped.size > 0 &&
    actorAllows(owner, 'grip') &&
    !active.stopWhenWeightZero &&
    (!active.duration || gripActive(active.cues, active.time / active.duration));
  eng.pose.apply(owner, grip);
  if (grip) eng.offhand.apply(eng.equipped);
}

type CueContext = Pick<
  LayerEngine,
  'root' | 'fixed' | 'listeners' | 'actorTime' | 'generation' | 'cueOwner' | 'vPos' | 'vDir'
> & { services?: Pick<AshfoxServices, 'spawnVfx' | 'playSound'> };

type StateCue = ModelStates['transitions'][number]['cues'][number];

function playAssetCue(
  services: CueContext['services'],
  cue: Pick<BoundCue, 'kind' | 'name'>,
  target: THREE.Object3D,
  owner: object,
) {
  if (cue.kind === 'vfx') void services?.spawnVfx(cue.name, target, owner);
  if (cue.kind === 'sound') void services?.playSound(cue.name, target, owner);
}

const stateRest = Symbol.for('ashfox.stateRest');
type StateJoint = THREE.Object3D & {
  [stateRest]?: { rotation: THREE.Quaternion; position: THREE.Vector3 };
};

/** Binding or rebinding restores the initial pose silently. */
export class AshfoxStateBinding {
  private readonly apply: ((value: number) => void)[];
  private readonly displayed: number[];
  private origin: number[];
  private pose: ModelStates['poses'][number];
  private duration = 0;
  private elapsed = 0;

  constructor(
    root: THREE.Object3D,
    private readonly table: ModelStates,
    private readonly emit: (cue: StateCue) => void,
  ) {
    if (!validModelStates(table) || !table.parts.length) throw new Error('Invalid model states');
    const joints = new Map<string, StateJoint | null>();
    root.traverse((node) => {
      const id = node.userData.ashfoxId;
      if (typeof id === 'string') joints.set(id, joints.has(id) ? null : node);
    });
    this.apply = table.parts.map(({ joint, motion }) => {
      const node = joints.get(joint);
      if (!node) throw new Error('Missing or ambiguous rigid joint ' + joint);
      const axis = new THREE.Vector3().setComponent('xyz'.indexOf(motion.slice(-1)), 1);
      const { rotation: rest, position } = (node[stateRest] ??= {
        rotation: node.quaternion.clone(),
        position: node.position.clone(),
      });
      if (motion.startsWith('slide')) {
        axis.applyQuaternion(rest);
        return (value) => {
          node.position.copy(position).addScaledVector(axis, value / 16);
          node.updateMatrix();
        };
      }
      return (value) => {
        node.quaternion.setFromAxisAngle(axis, (value * Math.PI) / 180).premultiply(rest);
        node.updateMatrix();
      };
    });
    this.pose = table.poses.find((p) => p.code === table.initial)!;
    this.displayed = [...this.pose.values];
    this.origin = [...this.displayed];
    this.sample();
  }
  get code() {
    return this.pose.code;
  }
  /** Restore or seek silently, including during a live transition. */
  seek(code: number) {
    return this.select(code, true);
  }
  change(code: number) {
    return this.select(code, false);
  }
  private select(code: number, seek: boolean) {
    const next = this.table.poses.find((p) => p.code === code);
    if (!next || (!seek && next === this.pose)) return false;
    const edge = seek
      ? undefined
      : this.table.transitions.find((e) => e.from === this.code && e.to === code);
    this.origin = [...this.displayed];
    this.pose = next;
    this.duration = edge?.duration ?? 0;
    this.elapsed = 0;
    this.sample();
    for (const cue of edge?.cues ?? []) this.emit(cue);
    return true;
  }
  update(seconds: number) {
    if (!Number.isFinite(seconds) || seconds < 0) throw new RangeError('Invalid state delta');
    if (this.elapsed === this.duration) return;
    this.elapsed = Math.min(this.duration, this.elapsed + seconds);
    this.sample();
  }
  private sample() {
    const t = this.duration ? this.elapsed / this.duration : 1;
    for (const [i, apply] of this.apply.entries()) {
      const value = this.pose.values[i]!;
      this.displayed[i] = t === 1 ? value : this.origin[i]! * (1 - t) + value * t;
      apply(this.displayed[i]!);
    }
  }
}

export function bindModelStates(
  root: THREE.Object3D,
  table: ModelStates,
  services: AshfoxServices,
) {
  return new AshfoxStateBinding(root, table, (cue) => playAssetCue(services, cue, root, root));
}

const emitEngineCue = (
  eng: CueContext,
  cue: BoundCue,
  slot?: LayerSlot,
  cycle = 0,
  reason?: AshfoxCueEvent['reason'],
): void => {
  if (slot && cue.edge === 'open') {
    slot.openCycle = cycle;
    slot.open.set(cue.eventId, cue);
  }
  if (slot && cue.edge === 'close' && !slot.open.delete(cue.eventId)) return;
  const revision = slot?.revision;
  const anchorObj = cue.target ?? eng.root;
  if (!eng.fixed && (cue.kind !== 'sound' || cue.semantic !== 'footstep'))
    playAssetCue(eng.services, cue, anchorObj, eng.cueOwner);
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
    cue: slot?.sourceClip
      ? { clip: slot.sourceClip.name, cycle, phase: cue.phase, edge: cue.edge }
      : undefined,
    reason,
    anchor: cue.anchor,
    worldPosition: [eng.vPos.x, eng.vPos.y, eng.vPos.z],
    worldQuaternion: anchorObj.getWorldQuaternion(new THREE.Quaternion()).toArray(),
    worldDirection: [eng.vDir.x, eng.vDir.y, eng.vDir.z],
    data: cue.payload ?? {},
  };
  for (const key of [cue.name, '*']) {
    const callbacks = eng.listeners.get(key);
    if (!callbacks) continue;
    for (const cb of callbacks) {
      cb(ev);
      if (slot?.revision !== revision) return;
    }
  }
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
  eng: CueContext,
  slot: LayerSlot,
  cycle: number,
  phase: number,
  reason: 'seek' | 'interrupt',
) => {
  const revision = slot.revision;
  const after = reason === 'seek' ? activeAt(slot, phase) : undefined;
  slot.ownsCues = !!after;
  for (const [id, cue] of slot.open) {
    if (cycle !== slot.openCycle || !after?.has(id))
      emitEngineCue(eng, { ...cue, edge: 'close', phase }, slot, slot.openCycle, reason);
    if (revision !== slot.revision) return;
  }
  if (!after) return;
  for (const [id, cue] of after) {
    if (!slot.open.has(id)) emitEngineCue(eng, { ...cue, phase }, slot, cycle, reason);
    if (revision !== slot.revision) return;
  }
};

export function retireActorCues(eng: LayerEngine, stop: boolean) {
  eng.services.retireOwner(eng.cueOwner, stop);
  eng.cueOwner = {};
}

/** Retire open effects on eviction without rewinding or reopening a window on resume. */
export function suspendActor(actor: AshfoxActor, removed = false) {
  const eng = actorEngines.get(actor)!;
  for (const layer of eng.order) {
    const slot = eng.layers[layer]!;
    if (!slot.open.size) continue;
    const owns = slot.ownsCues;
    interrupt(eng, slot);
    slot.ownsCues = owns;
  }
  retireActorCues(eng, !removed);
}

function interrupt(eng: CueContext, slot: LayerSlot) {
  const crossing = slot.queued ? slot.cues[slot.cursor - 1] : undefined;
  slot.queued = false;
  slot.revision++;
  if (slot.ownsCues || slot.open.size) {
    reconcile(eng, slot, slot.openCycle, crossing?.phase ?? slot.time / slot.duration, 'interrupt');
  }
}

const CLOCK_EPSILON = 1e-12;
function loopCount(slot: LayerSlot, delta: number) {
  const wraps = Math.floor((slot.time + delta) / slot.duration + CLOCK_EPSILON);
  return wraps <= MAX_LOOP_WRAPS && Number.isSafeInteger(slot.cycle + wraps) ? wraps : -1;
}

function canUpdateActor(
  eng: LayerEngine,
  lifecycle: AshfoxActorLifecycleState,
  deathTimer: number,
  dt: number,
) {
  if (!Number.isFinite(dt) || dt <= 0) return false;
  if (lifecycle === 'dead' || lifecycle === 'despawning') return Number.isFinite(deathTimer + dt);
  for (const layer of eng.order) {
    const slot = eng.layers[layer]!;
    if (!slot.action) continue;
    const delta = dt * slot.timeScale;
    if (!Number.isFinite(slot.time + delta) || delta <= 0) return false;
    if (slot.loop && slot.duration > 0 && loopCount(slot, delta) < 0) return false;
  }
  return Number.isFinite(eng.actorTime + dt);
}

function advanceClock(slot: LayerSlot, dt: number, owner: boolean) {
  slot.queued = false;
  if (!slot.clipName || !slot.duration) return;
  const { duration, cycle, time, curve, travel } = slot;
  let delta = dt * slot.timeScale;
  if (
    owner &&
    slot.weight > 0 &&
    travel?.mode === 'host' &&
    travel.distanceMeters &&
    curve?.speed
  ) {
    delta = travel.distanceMeters() / curve.speed;
    if (!Number.isFinite(delta) || delta < 0 || loopCount(slot, delta) < 0)
      throw new RangeError('Invalid host distance');
  }
  const wraps = slot.loop ? loopCount(slot, delta) : 0;
  slot.previous = time;
  slot.previousCycle = cycle;
  slot.time = Math.max(0, Math.min(duration, time + delta - wraps * duration));
  if (!slot.loop && duration - slot.time <= CLOCK_EPSILON * duration) slot.time = duration;
  slot.cycle += wraps;
  if (!owner || !delta || !slot.cues.length || slot.stopWhenWeightZero) return;
  slot.queued = true;
  slot.cursor = 0;
  slot.edgeCycle = cycle;
  slot.span = delta;
  while (
    slot.cursor < slot.cues.length &&
    slot.cues[slot.cursor]!.phase <= time / duration + CLOCK_EPSILON
  )
    slot.cursor++;
}

function nextEdge(slot: LayerSlot) {
  if (!slot.queued || !slot.ownsCues) return Infinity;
  if (slot.cursor === slot.cues.length) {
    slot.cursor = 0;
    slot.edgeCycle++;
  }
  const phase = slot.cues[slot.cursor]!.phase;
  if (
    slot.edgeCycle > slot.cycle ||
    (slot.edgeCycle === slot.cycle && phase > slot.time / slot.duration + CLOCK_EPSILON)
  )
    return Infinity;
  return (
    ((slot.edgeCycle - slot.previousCycle + phase) * slot.duration - slot.previous) / slot.span
  );
}

// At the seam, finish the old cycle before entering the next. Otherwise close before opening.
function earlierActorEdge(a: LayerSlot, at: number, b: LayerSlot, bt: number) {
  if (Math.abs(at - bt) > CLOCK_EPSILON) return at < bt ? a : b;
  const x = a.cues[a.cursor]!,
    y = b.cues[b.cursor]!;
  if (x.phase === 1 && y.phase === 0) return a;
  if (y.phase === 1 && x.phase === 0) return b;
  return x.edge <= y.edge ? a : b;
}

// Merge the sorted timelines without materializing a queue, even across skipped cycles.
function drainActorCues(eng: LayerEngine) {
  for (;;) {
    let slot: LayerSlot | undefined,
      time = Infinity;
    for (const layer of eng.order) {
      const candidate = eng.layers[layer]!;
      const at = nextEdge(candidate);
      if (at === Infinity) continue;
      if (!slot || earlierActorEdge(slot, time, candidate, at) === candidate) {
        slot = candidate;
        time = at;
      }
    }
    if (!slot) {
      for (const layer of eng.order) eng.layers[layer]!.queued = false;
      return;
    }
    emitEngineCue(eng, slot.cues[slot.cursor++]!, slot, slot.edgeCycle);
  }
}

function advanceLayers(eng: LayerEngine, dt: number) {
  if (eng.ambient) advanceClock(eng.ambient, dt, false);
  for (const layer of eng.order) advanceLayerFade(eng, eng.layers[layer]!, dt);
  syncAllLayerWeights(eng);
  let owner: LayerSlot | undefined;
  for (const layer of eng.order) {
    const slot = eng.layers[layer]!;
    const active = ownsLayer(eng, slot) && !slot.stopWhenWeightZero;
    if (!active && slot.ownsCues) interrupt(eng, slot);
    else if (active && slot.action && !slot.ownsCues && slot.duration)
      reconcile(eng, slot, slot.cycle, slot.time / slot.duration, 'seek');
    advanceClock(slot, dt, active);
    if (active && slot.travel && slot.weight) owner = slot;
  }
  if (owner) consumeLayerTravel(owner, eng.travelScratch);
}

function consumeLayerTravel(owner: LayerSlot, scratch: LayerEngine['travelScratch']) {
  const { curve, travel, time, previous, duration } = owner;
  const wraps = owner.cycle - owner.previousCycle;
  if (
    owner.weight > 0 &&
    !owner.stopWhenWeightZero &&
    curve &&
    travel?.mode === 'extract' &&
    (wraps || time !== previous)
  ) {
    travel.consume(localDelta(curve, previous / duration, wraps, time / duration, scratch));
  }
}

const ownsLayer = (eng: LayerEngine, slot: LayerSlot) => {
  const full = eng.layers.full;
  return (slot === full) === (full.action !== null && full.weight > 0);
};

const seekLayer = (eng: LayerEngine, slot: LayerSlot, seconds: number) => {
  assertFiniteNonNegative(seconds, 'layer.invalid-duration', 'seek', slot.layer);
  if (!slot.action || slot.duration <= 0) return;
  const cycle = slot.loop ? Math.floor(seconds / slot.duration) : 0;
  if (!Number.isSafeInteger(cycle)) throw new RangeError('Seek cycle overflow');
  retireActorCues(eng, true);
  const time = slot.loop ? seconds - cycle * slot.duration : Math.min(seconds, slot.duration);
  slot.queued = false;
  slot.revision++;
  slot.cycle = cycle;
  slot.time = time;
  if (eng.ambient) {
    eng.ambient.time = eng.ambient.offset;
    eng.ambient.cycle = 0;
    advanceClock(eng.ambient, seconds, false);
  }
  applyPose(eng);
  if (ownsLayer(eng, slot) && !slot.stopWhenWeightZero)
    reconcile(eng, slot, cycle, time / slot.duration, 'seek');
  else interrupt(eng, slot);
};

const transitionLayer = (eng: LayerEngine, name: string, transitionDuration: number) => {
  const layer = assertLayerName(eng, name);
  assertFiniteNonNegative(
    transitionDuration,
    'layer.invalid-duration',
    'transitionDuration',
    layer,
  );
  return layer;
};

const validatePlayInputs = (
  eng: LayerEngine,
  opts: AshfoxPlayOptions | undefined,
): {
  readonly layer: AshfoxActorLayer;
  readonly transitionDuration: number;
  readonly timeScale: number;
  readonly weight: number;
} => {
  const transitionDuration = opts?.transitionDuration ?? 0;
  const layer = transitionLayer(eng, opts?.layer ?? 'full', transitionDuration);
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
  return { layer, transitionDuration, timeScale, weight };
};

const prepareSlotTransition = (slot: LayerSlot, transitionDuration: number): void => {
  const captured = Math.min(1, Math.max(0, slotIncoming(slot) + slotOutgoing(slot)));
  slot.outgoingAction?.stop().setEffectiveWeight(0);
  if (transitionDuration > 0 && slot.action !== null) {
    slot.outgoingAction = slot.action;
    slot.outgoingTime = slot.time;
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

function enterActorClip(eng: LayerEngine, slot: LayerSlot, phaseMatch: boolean, revision: number) {
  if (ownsLayer(eng, slot)) {
    if (slot.layer === 'full') {
      for (const key of eng.order) {
        if (key !== slot.layer) interrupt(eng, eng.layers[key]!);
        if (revision !== slot.revision) return;
      }
    }
    if (revision !== slot.revision) return;
    applyPose(eng);
    enterLayerCues(eng, slot, phaseMatch, revision);
  }
}

function enterLayerCues(eng: CueContext, slot: LayerSlot, phaseMatch: boolean, revision: number) {
  if (phaseMatch) reconcile(eng, slot, slot.cycle, slot.time / slot.duration, 'seek');
  else {
    slot.ownsCues = true;
    for (const cue of slot.cues) {
      if (cue.phase !== 0 || revision !== slot.revision) break;
      emitEngineCue(eng, cue, slot);
    }
  }
}

/** The same layer can be sampled by a BAT or by an individual mixer. Mounting
 * changes the pose target only. The authored clock and cue owner stay put. */
export function createCrowdLayer() {
  return createLayerSlot('full');
}

export function prepareCrowdLayer(
  actor: AshfoxActor,
  clip: THREE.AnimationClip,
  duration: number,
  mask?: readonly string[],
) {
  const eng = actorEngines.get(actor)!;
  const cached = getCachedClip(eng, clip, 'full', 0, duration, mask);
  const cues = bindCues(clip, eng);
  const action = eng.mixer.clipAction(cached);
  return (slot: LayerSlot, ambient: ReturnType<typeof ambientLayer>) => {
    eng.ambient = ambient;
    applyAshfoxLoop(action, slot.loop);
    slot.sourceClip = cached;
    slot.action = action.reset().play();
    slot.cues = cues;
    eng.layers.full = slot;
    eng.generation = slot.generation;
    applyPose(eng);
  };
}

export function detachCrowdLayer(actor: AshfoxActor) {
  const eng = actorEngines.get(actor)!;
  const slot = eng.layers.full;
  eng.layers.full = createLayerSlot('full');
  slot.action?.stop();
  slot.action = null;
}

export function stepAmbient(slot: LayerSlot, dt: number) {
  advanceClock(slot, dt, false);
}
export function stepCrowdLayer(
  slot: LayerSlot,
  dt: number,
  scratch: LayerEngine['travelScratch'],
  actor?: AshfoxActor,
) {
  if (slot.loop && slot.duration && loopCount(slot, dt * slot.timeScale) < 0)
    throw new RangeError('Crowd loop overflow');
  advanceClock(slot, dt, true);
  consumeLayerTravel(slot, scratch);
  if (slot.queued && nextEdge(slot) === Infinity) slot.queued = false;
  if (actor) applyPose(actorEngines.get(actor)!);
}

export function deliverCrowdLayer(
  eng: CueContext,
  slot: LayerSlot,
  operation: 'start' | 'advance' | 'stop',
) {
  if (operation === 'stop') return interrupt(eng, slot);
  if (operation === 'start')
    return enterLayerCues(eng, slot, !!(slot.time || slot.cycle), slot.revision);
  while (nextEdge(slot) !== Infinity)
    emitEngineCue(eng, slot.cues[slot.cursor++]!, slot, slot.edgeCycle);
  slot.queued = false;
}

const startEngineClip = (
  eng: LayerEngine,
  clip: THREE.AnimationClip,
  actionName: string,
  opts?: AshfoxPlayOptions,
): THREE.AnimationAction | null => {
  const { layer, transitionDuration, timeScale, weight } = validatePlayInputs(eng, opts);
  const slot = eng.layers[layer]!;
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
  if (opts?.travel && !curve)
    throw new RangeError(
      'Travel requires a locomotion owner with resolved contacts or authored displacement',
    );
  const phaseMatch =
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
  const index =
    transitionDuration > 0 && slot.action ? (slot.slotIndex === 0 ? 1 : 0) : slot.slotIndex;
  const cached = getCachedClip(eng, clip, layer, index, duration, opts?.mask);
  const revision = slot.revision + 1;
  interrupt(eng, slot);
  if (revision !== slot.revision) return slot.action;
  restoreActorLayers(eng);
  prepareSlotTransition(slot, transitionDuration);
  const action = eng.mixer.clipAction(cached, eng.skeletonMasks.masks.get(layer)?.sampler?.root);
  applyAshfoxLoop(action, loop);
  action.reset();
  action.setEffectiveTimeScale(timeScale);
  action.time = nextTime;
  action.play();
  slot.clipName = actionName;
  slot.sourceClip = cached;
  slot.action = action;
  slot.cues = cues;
  slot.time = nextTime;
  slot.duration = Math.max(duration, 0);
  slot.cycle = 0;
  slot.loop = loop;
  slot.timeScale = timeScale;
  slot.owner = layer === 'full' ? (opts?.owner ?? { priority: 0, allow: [] }) : undefined;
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
  enterActorClip(eng, slot, phaseMatch, revision);
  bumpMotionEpoch(eng.root);
  return action;
};

const readEngineLayerState = (eng: LayerEngine, layer: AshfoxActorLayer): AshfoxActorLayerState => {
  const slot = eng.layers[layer]!;
  const scale =
    layer === 'full' ? 1 : (1 - fullBodyOverride(eng)) * eng.skeletonMasks.masks.get(layer)!.weight;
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
  readonly services: ActorServices;
  readonly getManifest: () => Promise<AshfoxManifest>;
  readonly baseUrl: string | undefined;
  readonly spawnChild: (assetId: string) => Promise<AshfoxActor>;
  readonly onDispose: () => void;
}

function canPlayActorClip(eng: LayerEngine, playOpts?: AshfoxPlayOptions) {
  const full = eng.layers.full;
  if (playOpts?.owner && playOpts.layer && playOpts.layer !== 'full')
    throw new RangeError('Only full actions take priority');
  if ((playOpts?.layer ?? 'full') === 'full') {
    const next = playOpts?.owner ?? { priority: 0, allow: [] };
    const current = full.action && full.weight && !full.stopWhenWeightZero && full.owner;
    if (selectPoseOwner(current ? [current, next] : [next]) !== next) return false;
  }
  return true;
}

function actorPlayback(
  id: string,
  eng: LayerEngine,
  actions: () => ReadonlyMap<string, THREE.AnimationClip>,
  alive: () => boolean,
  holdLodForLayers: () => void,
): Pick<
  AshfoxActor,
  | 'play'
  | 'setGrip'
  | 'setAim'
  | 'setReaction'
  | 'setReactionWeight'
  | 'setLayerWeight'
  | 'stopLayer'
  | 'seekLayer'
  | 'getLayerState'
> {
  return {
    play(clipName, playOpts) {
      if (!alive()) return null;
      const clip = requiredAction(actions(), clipName, id, playOpts?.layer);
      if (!canPlayActorClip(eng, playOpts)) return null;
      const action = startEngineClip(eng, clip, clipName, playOpts);
      holdLodForLayers();
      return action;
    },
    setGrip(enabled) {
      if (alive()) eng.gripRequested = enabled;
    },
    setAim(yaw, pitch, lookYaw, lookPitch) {
      if (alive()) eng.pose.setAim(yaw, pitch, lookYaw, lookPitch);
    },
    setReaction(channel, joints, weight = 1) {
      assertValidWeight(weight, channel);
      if (alive()) eng.pose.reaction(channel).bind(joints, weight);
    },
    setReactionWeight(channel, weight) {
      assertValidWeight(weight, channel);
      if (alive()) eng.pose.reaction(channel).weight = weight;
    },
    setLayerWeight(layer, weight, transitionDuration = 0) {
      const validLayer = transitionLayer(eng, layer, transitionDuration);
      assertValidWeight(weight, validLayer);
      setWeightTarget(eng.layers[validLayer]!, weight, transitionDuration, false);
      syncAllLayerWeights(eng);
    },
    stopLayer(layer, transitionDuration = 0) {
      const validLayer = transitionLayer(eng, layer, transitionDuration);
      const slot = eng.layers[validLayer]!;
      if (!isStride(slot.purpose) && slot.action) eng.pose.clear();
      if (transitionDuration === 0) clearLayerSlot(eng, slot);
      else {
        setWeightTarget(slot, 0, transitionDuration, true);
        interrupt(eng, slot);
      }
      syncAllLayerWeights(eng);
      applyPose(eng);
      holdLodForLayers();
      bumpMotionEpoch(eng.root);
    },
    seekLayer: (layer, seconds) =>
      seekLayer(eng, eng.layers[assertLayerName(eng, layer)]!, seconds),
    getLayerState: (layer) => readEngineLayerState(eng, assertLayerName(eng, layer)),
  };
}

export const validateChild = (
  eng: LayerEngine,
  hostRig: AshfoxActor['rig'],
  socket: string,
  child: AshfoxActor,
): THREE.Object3D => {
  eng.offhand.bind(socket, child);
  return validateEquipBinding(
    eng.anchors,
    hostRig,
    socket,
    readAshfoxArmorMeta(child.root, undefined, socket) ?? child.armor,
  );
};

export const commitEquippedChild = (
  eng: LayerEngine,
  socket: string,
  mount: THREE.Object3D,
  child: AshfoxActor | null,
): void => {
  const { equipped } = eng;
  if (mount.userData.ashfox?.hook?.props?.role === 'grip') {
    if (equipped.has(socket)) eng.pose.clear();
    eng.gripRequested = child !== null;
  }
  const previous = equipped.get(socket);
  if (previous) releaseEquipment(previous);
  equipped.delete(socket);
  if (!child) return;
  mount.add(child.root);
  alignEquipNodeToMount(child.root, child.anchors);
  equipped.set(socket, child);
};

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
    vPos: new THREE.Vector3(),
    vDir: new THREE.Vector3(),
    ...bindActorSkeleton(root, hooks),
    mixer: new THREE.AnimationMixer(root),
    cueOwner: {},
    generation: 0,
    actorTime: 0,
    gripRequested: false,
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
  let actions = bindActorActions(eng, activeTemplate.animations);
  let furniture = structurePlayback(root, activeTemplate.animations);
  let actorDisposed = false;
  let lifecycle: AshfoxActorLifecycleState = 'alive';
  let deathOpts: AshfoxDeathOptions | undefined;
  let deathTimer = 0;
  let deathBaseY = 0;
  let despawnDone = false;
  let animFrame = 0;

  const holdLodForLayers = (): void => {
    const anyNonLoop = eng.order.some(
      (key) => eng.layers[key]!.action !== null && !eng.layers[key]!.loop,
    );
    holdPosedLod(lod, lifecycle === 'dying' || lifecycle === 'dead' || anyNonLoop);
  };

  const enterDead = (): void => {
    lifecycle = 'dead';
    deathTimer = 0;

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

  const unequipSocket = (socket: string): void => {
    equipGen.invalidate(socket);
    if (!equipped.has(socket)) return;
    commitEquippedChild(eng, socket, eng.anchors[socket]!, null);
    applyPose(eng);
  };

  const commitDamageTemplate = (
    next: AshfoxInstance,
    target: AshfoxManifestAsset,
    bindings: ReturnType<typeof bindActorSkeleton>,
  ): void => {
    clearActorLayers(eng);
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
    actions = bindActorActions(eng, activeTemplate.animations);
    furniture = structurePlayback(root, activeTemplate.animations);
    eng.mixer = new THREE.AnimationMixer(root);
    Object.assign(eng, bindings);

    animFrame = 0;
    lod = buildLodGroup(root);
    holdLodForLayers();
    for (const [s, ch] of saved) {
      const survivingMount = Object.hasOwn(eng.anchors, s) ? eng.anchors[s] : undefined;
      if (survivingMount) {
        survivingMount.add(ch.root);
        alignEquipNodeToMount(ch.root, ch.anchors);
      } else {
        releaseEquipment(ch);
        equipped.delete(s);
      }
    }
    applyPose(eng);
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
        commitEquippedChild(eng, socket, validateChild(eng, hostRig, socket, child), child);
      } catch (err) {
        child.dispose();
        throw err;
      }
      applyPose(eng);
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
            ? validateChild(eng, hostRig, item.socket, item.child)
            : resolveSocketMount(eng.anchors, item.socket);
        }
      } catch (err) {
        for (const item of staged) item.child?.dispose();
        throw err;
      }
      const result: Record<string, AshfoxActor | null> = {};
      for (const { socket, mount, child } of staged) {
        commitEquippedChild(eng, socket, mount, child);
        result[socket] = child;
      }
      applyPose(eng);
      return result;
    },
    unequip: unequipSocket,
    unequipAllArmor() {
      armorUnequipSeq += 1;
      equipGen.invalidateMatching((s) => s.startsWith('armor_'));
      let removed = false;
      for (const [socket, child] of [...equipped.entries()]) {
        if (!isArmorEquippedEntry(socket, child.root, child.armor)) continue;
        equipGen.invalidate(socket);
        commitEquippedChild(eng, socket, eng.anchors[socket]!, null);
        removed = true;
      }
      if (removed) applyPose(eng);
    },
    getEquippedArmor() {
      const out: Record<string, string> = {};
      for (const socket of [...equipped.keys()].sort()) {
        const child = equipped.get(socket)!;
        if (isArmorEquippedEntry(socket, child.root, child.armor)) out[socket] = child.id;
      }
      return out;
    },
    ...actorPlayback(
      id,
      eng,
      () => actions,
      () => lifecycle === 'alive',
      holdLodForLayers,
    ),
    die(clipName, opts) {
      if (lifecycle !== 'alive') return null;
      const name = clipName ?? collapseAction(actions);
      const clip = name && requiredAction(actions, name, id);
      lifecycle = 'dying';
      eng.gripRequested = false;
      eng.pose.clear();
      deathOpts = opts;
      deathTimer = 0;
      deathBaseY = root.position.y;
      despawnDone = false;
      retireActorCues(eng, false);
      for (const key of eng.skeletonMasks.masks.keys()) clearLayerSlot(eng, eng.layers[key]!);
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
      retireActorCues(eng, true);
      eng.pose.clear();
      furniture?.(null);
      furniture = undefined;
      clearActorLayers(eng);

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
      poseActorFrame(eng, dt, eye, animFrame);
      animFrame++;
      drainActorCues(eng);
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
      eng.fixed?.();
      eng.pose.clear();
      equipGen.invalidateAll();
      damageGen.invalidateAll();
      for (const ch of equipped.values()) releaseEquipment(ch);
      equipped.clear();
      clearActorLayers(eng);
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
  actorEngines.set(actor, eng);
  return actor;
}
