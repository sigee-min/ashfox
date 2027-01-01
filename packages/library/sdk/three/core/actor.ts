import { requireSimulationModule } from '../../spec/simulation';
import { resolveRelUrl } from './assetUrl';
import type { ModelStates } from '../../spec/gameNested';
import { validModelStates } from '../../spec/gameManifest';
import {
  gripActive,
  selectPoseOwner,
  type PoseOwner,
  type PoseMask,
} from '../../language/poseBindings';
import { actorAnimation, createActorPose, actorAllows, actorRig, poseSources } from './actorPose';
import { isTravelCurve, type TravelCurve } from '../../language/motion';
import { createTravelScratch, localDelta } from './travel';
import * as THREE from 'three';
import {
  joinPoseRigs,
  releasePoseRig,
  type AshfoxPoseRig,
  poseTime,
  type AshfoxPoseLayer,
} from './pose';
import { createOffhandIk } from './armIk';
import { ChannelColors, channelTargets } from './channels';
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
  resolveSocketMount,
  resolveWorldPos,
} from './helpers';
import type {
  AshfoxActor,
  AshfoxActorLayer,
  AshfoxActorLayerState,
  AshfoxActorLifecycleState,
  AshfoxActorMotionPurpose,
  AshfoxCameraTarget,
  AshfoxCueCallback,
  AshfoxCueEvent,
  AshfoxCueRecord,
  AshfoxDamageStateKind,
  AshfoxDeathOptions,
  AshfoxEntityWorld,
  AshfoxHooksDoc,
  AshfoxManifest,
  AshfoxManifestAsset,
  AshfoxPlayOptions,
  AshfoxRigMeta,
} from './types';
import { playAssetCue, type ActorServices } from './gameplay/feedback';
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

type BoundCue = AshfoxCueRecord & {
  readonly target?: THREE.Object3D;
  readonly sampleAnchor?: () => void;
};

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
  outgoing?: {
    action: THREE.AnimationAction;
    name: string | null;
    time: number;
    weight: number;
    scale: number;
  };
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
  ramp?: { from: number; outFrom: number; to: number; elapsed: number; duration: number };
  fadeElapsed: number;
  fadeDuration: number;
  stopWhenWeightZero: boolean;
}

const poseBindings = new WeakMap<THREE.AnimationClip, { clip: number; selection?: number[] }>();
interface SkeletonMasks {
  readonly all: Map<string, THREE.Object3D>;
  readonly masks: Map<string, PoseMask & { members: Set<string>; ordered: boolean }>;
}

type ActorMotion = { id: string; rig: AshfoxPoseRig; release: () => void };
function updateMotionCache(eng: LayerEngine, rig: AshfoxPoseRig) {
  const indices = new Map(rig.clips.map((c, i) => [c.name, i]));
  for (const [key, clip] of eng.clipCache) {
    const i = indices.get(clip.name);
    if (i !== undefined) poseBindings.get(clip)!.clip = i;
    else {
      eng.mixer.uncacheClip(clip);
      eng.clipCache.delete(key);
    }
  }
  eng.pose.replace(rig);
}
function assertInactiveMotion(eng: LayerEngine, set: ActorMotion) {
  const names = new Set(set.rig.clips.map((c) => c.name));
  for (const l of Object.values(eng.layers)) {
    if ([l.action, l.outgoing?.action].some((a) => a && names.has(a.getClip().name)))
      throw new Error('Motion set still playing');
  }
}
function actorMotionBindings(
  eng: LayerEngine,
  template: AshfoxInstance['template'],
  asset: AshfoxManifestAsset,
) {
  eng.paint = bindPaintTracks(eng.root, template.animations);
  let actions = animationActions(template.animations);
  eng.ambient = ambientLayer(actions, eng.root.id);
  applyPaint(eng);
  const sets = new Map<string, ActorMotion>();
  const base = eng.pose.rig;
  function commit(next: ActorMotion[]) {
    if (!base) throw new Error('Missing actor rig');
    const rig = next.length
      ? joinPoseRigs(
          base,
          next.map((s) => s.rig),
        )
      : base;
    try {
      const extra = rig.clips.slice(base.clips.length).map(actorAnimation);
      for (const clip of extra) {
        bindCues(clip, eng);
        bindPosePaint(clip);
      }
      const actions = animationActions([...template.animations, ...extra]);
      const ambient = ambientLayer(actions, eng.root.id);
      const previous = eng.pose.rig!;
      updateMotionCache(eng, rig);
      if (eng.ambient?.clipName !== ambient?.clipName) eng.ambient = ambient;
      applyPaint(eng);
      if (previous !== base) releasePoseRig(previous);
      return actions;
    } catch (error) {
      if (rig !== base) releasePoseRig(rig);
      throw error;
    }
  }
  return {
    asset,
    get actions() {
      return actions;
    },
    attach(set: ActorMotion) {
      if (sets.has(set.id)) throw new Error('Duplicate motion set ' + set.id);
      actions = commit([...sets.values(), set]);
      sets.set(set.id, set);
      return () => {
        if (sets.get(set.id) !== set) return;
        assertInactiveMotion(eng, set);
        actions = commit([...sets.values()].filter((s) => s !== set));
        sets.delete(set.id);
        set.release();
      };
    },
    clear() {
      eng.mixer.stopAllAction();
      eng.clipCache.clear();
      if (eng.pose.rig && eng.pose.rig !== base) releasePoseRig(eng.pose.rig);
      for (const s of sets.values()) s.release();
      sets.clear();
    },
  };
}
/** Gameplay borrows the existing mixer, joints and equipment bindings. */
export const actorEngines = new WeakMap<AshfoxActor, LayerEngine>();
type PaintTrack = {
  mask: number;
  value: number;
  track?: THREE.KeyframeTrack;
  joint?: number;
  keys?: [number, boolean][];
};
const paintTracks = new WeakMap<THREE.AnimationClip, PaintTrack[]>();
function bindPosePaint(clip: THREE.AnimationClip) {
  const source = poseSources.get(clip);
  if (!source) return false;
  paintTracks.set(
    clip,
    source.paint.map(([joint, choice, keys]) => {
      if (typeof choice === 'string') throw new Error('Unbound motion expression ' + choice);
      return { ...choice, joint, keys };
    }),
  );
  return true;
}
export function bindPaintTracks(root: THREE.Object3D, clips: readonly THREE.AnimationClip[]) {
  const targets = new Map<string, { mask: number; value: number }>();
  const meshes: THREE.Mesh[] = [];
  root.traverse((node) => {
    if (node.userData.ashfoxPatch) targets.set(node.name, node.userData.ashfoxPatch);
    if (node instanceof THREE.Mesh) meshes.push(node);
  });
  if (!targets.size) return;
  for (const clip of clips) {
    if (paintTracks.has(clip) || bindPosePaint(clip)) continue;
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
  for (const { track, mask, value, keys } of tracks) {
    if (keys) {
      let i = 0;
      while (i + 1 < keys.length && keys[i + 1]![0] <= Math.fround(slot.time)) i++;
      if (keys[i]?.[1]) word = (word & ~mask) | value;
      continue;
    }
    if (!track) continue;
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
function applyPaint(eng: LayerEngine) {
  if (!eng.paint) return;
  let word = selectPaint(eng.ambient, 0);
  for (const layer of eng.order) {
    const slot = eng.layers[layer]!;
    if (slot.action && slot.weight > 0) word = selectPaint(slot, word);
  }
  for (const mesh of eng.paint) mesh.userData.ashfoxChoice = word;
}

interface ActorDeath {
  readonly opts?: AshfoxDeathOptions;
  readonly baseY: number;
  seconds: number;
  despawned: boolean;
}
interface LayerEngine {
  lifecycle: AshfoxActorLifecycleState;
  /** Set by `die`, read once the collapse has played. */
  death?: ActorDeath;
  motions?: ReturnType<typeof actorMotionBindings>;
  hostRig?: AshfoxRigMeta;
  paint?: THREE.Mesh[];
  ambient?: ReturnType<typeof ambientLayer>;
  world?: AshfoxEntityWorld;
  /** World velocity of the root between its last two samples, in m/s. */
  readonly velocity: THREE.Vector3;
  readonly sampled: THREE.Vector3;
  /** Parent of the root at the last sample. Undefined until there is one. */
  carrier?: THREE.Object3D | null;
  /** Clocks and pose. An equipped child delivers its cues only after its host is posed. */
  step(dt: number, eye?: AshfoxCameraTarget): boolean;
  deliver(dt: number): void;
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
  readonly colors: ChannelColors;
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
  outgoing: undefined,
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
  ramp: undefined,
  fadeElapsed: 0,
  fadeDuration: 0,
  stopWhenWeightZero: false,
});

const clearLayerSlot = (eng: LayerEngine, slot: LayerSlot): void => {
  const revision = slot.revision + 1;
  interrupt(eng, slot);
  if (revision !== slot.revision) return;

  slot.action?.stop().setEffectiveWeight(0);
  slot.outgoing?.action.stop().setEffectiveWeight(0);
  Object.assign(slot, createLayerSlot(slot.layer), { revision });
};

function clearActorLayers(eng: LayerEngine) {
  for (const id of eng.order) clearLayerSlot(eng, eng.layers[id]!);
  applyPaint(eng);
  eng.pose.apply([], undefined, []);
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
      ordered,
    });
    for (const id of members) covered.add(id);
  }
  return masks;
}

const buildSkeletonMasks = (root: THREE.Object3D): SkeletonMasks => {
  const all = new Map<string, THREE.Object3D>();
  const raw: PoseMask[] = [];
  root.traverse((node) => {
    const { ashfox, ashfoxPatch } = node.userData;
    const id = ashfoxPatch ? node.parent?.userData.ashfox?.id : ashfox?.id;
    if (!id) return;
    const target = node.name || node.uuid;
    if (!ashfoxPatch && all.has(id))
      throw new Error(
        `Ambiguous animation target "${target}" for joint "${id}" on "${root.name}".`,
      );

    if (!ashfoxPatch) all.set(id, node);
    if (ashfox?.masks) raw.push(...ashfox.masks);
  });
  return { all, masks: bindPoseMasks(raw, all) };
};

const bindActorSkeleton = (
  root: THREE.Object3D,
  template: AshfoxInstance['template'],
  hooks?: AshfoxHooksDoc,
  fallback?: AshfoxRigMeta,
  equipped?: ReadonlyMap<string, AshfoxActor>,
) => {
  const hostRig = readAshfoxRigMeta(root, fallback);
  const anchors = collectAnchors(root, hooks);
  const rig = actorRig(template.scene, root, template.animations);
  const offhand = createOffhandIk(
    anchors,
    rig,
    (child) => actorEngines.get(child)?.offhand.support,
  );
  for (const [socket, child] of equipped ?? [])
    if (anchors[socket]) validateChild({ anchors, offhand, hostRig }, socket, child);
  const skeletonMasks = buildSkeletonMasks(root);
  const order = [...skeletonMasks.masks.keys(), 'full'];
  const layers: LayerEngine['layers'] = Object.assign(Object.create(null), {
    full: createLayerSlot('full'),
  });
  for (const id of skeletonMasks.masks.keys()) layers[id] = createLayerSlot(id);
  return {
    anchors,
    hostRig,
    offhand,
    skeletonMasks,
    order,
    layers,
    pose: createActorPose(rig, skeletonMasks.all, root),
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
  slot.stopWhenWeightZero = stop;
  if (duration === 0) {
    slot.ramp = undefined;
    slot.weight = weight;
    if (slot.outgoing) slot.outgoing.scale = weight;
  } else {
    slot.ramp = {
      from: slot.weight,
      outFrom: slot.outgoing?.scale ?? 0,
      to: weight,
      elapsed: 0,
      duration,
    };
  }
};

const advanceLayerFade = (eng: LayerEngine, slot: LayerSlot, dt: number): void => {
  const { ramp } = slot;
  if (ramp) {
    ramp.elapsed += dt;
    if (ramp.elapsed >= ramp.duration) {
      setWeightTarget(slot, ramp.to, 0, slot.stopWhenWeightZero);
      if (slot.stopWhenWeightZero) clearLayerSlot(eng, slot);
    } else {
      const t = ramp.elapsed / ramp.duration;
      slot.weight = ramp.from + (ramp.to - ramp.from) * t;
      if (slot.outgoing) slot.outgoing.scale = ramp.outFrom + (ramp.to - ramp.outFrom) * t;
    }
  }
  const { outgoing } = slot;
  if (outgoing) {
    const { action } = outgoing;
    const elapsed = outgoing.time + dt * action.timeScale;
    outgoing.time = poseTime(
      elapsed,
      action.getClip().duration,
      action.loop === THREE.LoopRepeat,
    )[1]!;
  }
  if (!slot.fadeDuration) return;
  slot.fadeElapsed = Math.min(slot.fadeDuration, slot.fadeElapsed + dt);
  if (slot.fadeElapsed >= slot.fadeDuration) {
    slot.fadeDuration = 0;
    outgoing?.action.stop().setEffectiveWeight(0);
    slot.outgoing = undefined;
  }
};

const fadeProgress = (slot: LayerSlot) =>
  slot.fadeDuration ? slot.fadeElapsed / slot.fadeDuration : 1;
const slotIncoming = (slot: LayerSlot) => (slot.action ? slot.weight * fadeProgress(slot) : 0);
const slotOutgoing = (slot: LayerSlot) =>
  slot.outgoing ? slot.outgoing.weight * (1 - fadeProgress(slot)) * slot.outgoing.scale : 0;
const slotWeight = (slot: LayerSlot) =>
  Math.min(1, Math.max(0, slotIncoming(slot) + slotOutgoing(slot)));

const applySlotWeights = (slot: LayerSlot, scale: number): void => {
  slot.action?.setEffectiveWeight(slotIncoming(slot) * scale);
  slot.outgoing?.action.setEffectiveWeight(slotOutgoing(slot) * scale);
};

const syncAllLayerWeights = (eng: LayerEngine): void => {
  const override = slotWeight(eng.layers.full);
  applySlotWeights(eng.layers.full, 1);
  for (const mask of eng.skeletonMasks.masks.values()) {
    const slot = eng.layers[mask.id]!;
    applySlotWeights(slot, mask.weight * (1 - override));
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
    const paint = paintTracks.get(clip);
    cached = new THREE.AnimationClip(clip.name, duration, []);
    const rig = eng.pose.rig;
    const index = rig?.clips.findIndex((c) => c.name === clip.name) ?? -1;
    const source = rig?.clips[index];
    if (!rig || !source) throw new Error('Unbound clip ' + clip.name);
    const mask = resolveValidatedMask(layer, explicit, eng.skeletonMasks);
    let selection: number[] | undefined;
    if (layer !== 'full' || explicit) {
      const selected = [
        ...new Set([...source.tracks.map((t) => t.joint), ...source.paint.map((p) => p[0])]),
      ].filter((i) => mask.has(rig.joints[i]!.id!));
      if (!selected.length)
        throw new AshfoxActorLayerError(
          'layer.channel-outside-mask',
          'No eligible tracks in ' + clip.name,
          layer,
        );
      selection = selected;
    }
    poseBindings.set(cached, { clip: index, selection });
    if (paint?.length) {
      paintTracks.set(
        cached,
        selection ? paint.filter((p) => selection.includes(p.joint!)) : paint,
      );
    }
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
  if (eng.equipped.size)
    for (const child of eng.equipped.values()) actorEngines.get(child)!.step(dt);
  if (
    (interval > 0 && animFrame % interval === 0) ||
    eng.equipped.size ||
    eng.order.some((layer) => nextEdge(eng.layers[layer]!) !== Infinity)
  )
    applyPose(eng);
}

function poseContributions(eng: LayerEngine) {
  const rig = eng.pose.rig;
  const layers: AshfoxPoseLayer[] = [];
  if (!rig) return layers;
  const full = eng.layers.full;
  if (full.action && !full.outgoing && full.action.getEffectiveWeight() === 1) {
    const { clip, selection } = poseBindings.get(full.action.getClip())!;
    return [{ clip, selection, seconds: full.time, weight: 1 }];
  }
  for (const [index, key] of eng.order.entries()) {
    const slot = eng.layers[key]!;
    const mask = eng.skeletonMasks.masks.get(key);
    for (const action of [slot.outgoing?.action, slot.action]) {
      if (!action || !action.getEffectiveWeight()) continue;
      const source = action.getClip();
      const { clip, selection } = poseBindings.get(source)!;
      layers.push({
        clip,
        seconds: action.time,
        weight: action.getEffectiveWeight(),
        selection,
        additive: mask?.mode === 'additive',
        group: mask?.ordered ? index + 1 : 0,
      });
    }
  }
  return layers.sort((a, b) => a.group! - b.group!);
}
function applyPose(eng: LayerEngine) {
  for (const layer of eng.order) {
    const slot = eng.layers[layer]!;
    if (slot.action) {
      slot.action.time = slot.time;
      slot.action.paused = !slot.loop && slot.time === slot.duration;
    }
    if (slot.outgoing) slot.outgoing.action.time = slot.outgoing.time;
  }

  applyPaint(eng);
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
  eng.pose.apply(poseContributions(eng), owner, grip ? eng.offhand.inputs(eng.equipped) : []);
}

type CueContext = Pick<
  LayerEngine,
  'root' | 'world' | 'listeners' | 'cueOwner' | 'vPos' | 'vDir'
> & { services?: Pick<ActorServices, 'feedback'>; velocity?: THREE.Vector3 };

type StateCue = ModelStates['transitions'][number]['cues'][number];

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
  services: Pick<AshfoxServices, 'spawnVfx' | 'playSound'>,
) {
  return new AshfoxStateBinding(root, table, (cue) => playAssetCue(services, cue, root, root));
}

const emitEngineCue = (
  eng: CueContext,
  clock: LayerSlot | LayerEngine,
  cue: BoundCue,
  cycle = 0,
  reason?: AshfoxCueEvent['reason'],
): void => {
  const slot = 'layer' in clock ? clock : undefined;
  if (slot && cue.edge === 'open') {
    slot.openCycle = cycle;
    slot.open.set(cue.eventId, cue);
  }
  if (slot && cue.edge === 'close' && !slot.open.delete(cue.eventId)) return;
  const revision = slot?.revision;
  cue.sampleAnchor?.();
  const anchorObj = cue.target ?? eng.root;
  anchorObj.updateWorldMatrix(true, false);
  anchorObj.getWorldPosition(eng.vPos);
  anchorObj.getWorldDirection(eng.vDir);
  const ev: AshfoxCueEvent = {
    name: cue.name,
    semantic: cue.semantic,
    foot: cue.foot,
    kind: cue.kind,
    time: 'layer' in clock ? cue.phase * clock.duration : clock.actorTime,
    layer: slot?.layer ?? 'full',
    eventId: cue.eventId,
    instance: eng.root.uuid,
    generation: clock.generation,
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
  eng.services?.feedback.deliver(ev, anchorObj, eng, (cycle + cue.phase) * (slot?.duration ?? 0));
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
      emitEngineCue(eng, slot, { ...cue, edge: 'close', phase }, slot.openCycle, reason);
    if (revision !== slot.revision) return;
  }
  if (!after) return;
  for (const [id, cue] of after) {
    if (!slot.open.has(id)) emitEngineCue(eng, slot, { ...cue, phase }, cycle, reason);
    if (revision !== slot.revision) return;
  }
};

function retireActorCues(eng: LayerEngine, stop: boolean) {
  eng.services.retireOwner(eng.cueOwner, stop);
  eng.cueOwner = {};
}

function dropRootSample(eng: LayerEngine) {
  eng.carrier = undefined;
  eng.velocity.setScalar(0);
}

/** Only footsteps on the host's ground read the travel. A new parent starts over, and a
 * move in no time is a placement. */
function sampleRoot(eng: LayerEngine, dt: number) {
  const { root, sampled, velocity, vPos } = eng;
  if (!eng.world?.ground || eng.carrier !== root.parent) dropRootSample(eng);
  if (!eng.world?.ground) return;
  root.getWorldPosition(vPos);
  if (dt && eng.carrier !== undefined) velocity.subVectors(vPos, sampled).divideScalar(dt);
  sampled.copy(vPos);
  eng.carrier = root.parent;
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
  const wraps = poseTime(slot.time + delta, slot.duration, true)[0]!;
  return wraps <= MAX_LOOP_WRAPS && Number.isSafeInteger(slot.cycle + wraps) ? wraps : -1;
}

/** Ends what the actor does and remembers where its body lies. */
function beginDeath(eng: LayerEngine, opts?: AshfoxDeathOptions) {
  eng.lifecycle = 'dying';
  eng.gripRequested = false;
  eng.pose.clear();
  eng.death = { opts, baseY: eng.root.position.y, seconds: 0, despawned: false };
  retireActorCues(eng, false);
  for (const key of eng.skeletonMasks.masks.keys()) clearLayerSlot(eng, eng.layers[key]!);
}

/** Holds the body, then sinks it. True once, when the sunken body is to be disposed. */
function advanceDeath(eng: LayerEngine, death: ActorDeath, dt: number): boolean {
  const { opts } = death;
  death.seconds += dt;
  if (eng.lifecycle === 'dead') {
    if (opts?.holdSeconds !== undefined && death.seconds >= opts.holdSeconds) {
      eng.lifecycle = 'despawning';
      death.seconds = 0;
    }
    return false;
  }
  const u = Math.min(1, death.seconds / Math.max(0.01, opts?.fadeSeconds ?? 1));
  eng.root.position.y = death.baseY - (opts?.sinkMeters ?? 0.6) * u;
  if (u < 1 || death.despawned) return false;
  death.despawned = true;
  eng.root.visible = false;
  opts?.onDespawn?.();
  return opts?.autoDispose !== false;
}

function canUpdateActor(eng: LayerEngine, dt: number) {
  if (!Number.isFinite(dt) || dt <= 0) return false;
  if (eng.lifecycle === 'dead' || eng.lifecycle === 'despawning')
    return Number.isFinite(eng.death!.seconds + dt);
  for (const layer of eng.order) {
    const slot = eng.layers[layer]!;
    if (!slot.action) continue;
    const delta = dt * slot.timeScale;
    if (!Number.isFinite(slot.time + delta) || delta <= 0) return false;
    if (
      slot.loop &&
      slot.duration > 0 &&
      delta >= slot.duration - slot.time &&
      loopCount(slot, delta) < 0
    )
      return false;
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
  const clock = poseTime(time + delta, duration, slot.loop);
  const wraps = clock[0]!;
  slot.previous = time;
  slot.previousCycle = cycle;
  slot.time = clock[1]!;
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
    emitEngineCue(eng, slot, slot.cues[slot.cursor++]!, slot.edgeCycle);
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
  const clock = poseTime(seconds, slot.duration, slot.loop);
  const cycle = clock[0]!;
  if (!Number.isSafeInteger(cycle)) throw new RangeError('Seek cycle overflow');
  retireActorCues(eng, true);
  dropRootSample(eng);
  const time = clock[1]!;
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
  const captured = slotWeight(slot);
  slot.outgoing?.action.stop().setEffectiveWeight(0);
  if (transitionDuration > 0 && slot.action) {
    slot.outgoing = {
      action: slot.action,
      name: slot.clipName,
      time: slot.time,
      weight: captured,
      scale: 1,
    };
  } else {
    slot.action?.stop().setEffectiveWeight(0);
    slot.outgoing = undefined;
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
      emitEngineCue(eng, slot, cue);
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
    emitEngineCue(eng, slot, slot.cues[slot.cursor++]!, slot.edgeCycle);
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

  prepareSlotTransition(slot, transitionDuration);
  slot.slotIndex = index;
  const action = eng.mixer.clipAction(cached);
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
  slot.ramp = undefined;
  slot.stopWhenWeightZero = false;
  syncAllLayerWeights(eng);
  enterActorClip(eng, slot, phaseMatch, revision);
  bumpMotionEpoch(eng.root);
  return action;
};

const readEngineLayerState = (eng: LayerEngine, layer: AshfoxActorLayer): AshfoxActorLayerState => {
  const slot = eng.layers[layer]!;
  const scale =
    layer === 'full'
      ? 1
      : (1 - slotWeight(eng.layers.full)) * eng.skeletonMasks.masks.get(layer)!.weight;
  return {
    layer,
    clip: slot.clipName,
    outgoingClip: slot.outgoing?.name ?? null,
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
  readonly world: AshfoxEntityWorld;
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
      if (eng.lifecycle !== 'alive') return null;
      const clip = requiredAction(eng.motions!.actions, clipName, id, playOpts?.layer);
      if (!canPlayActorClip(eng, playOpts)) return null;
      const action = startEngineClip(eng, clip, clipName, playOpts);
      holdLodForLayers();
      return action;
    },
    setGrip(enabled) {
      if (eng.lifecycle === 'alive') eng.gripRequested = enabled;
    },
    setAim(yaw, pitch, lookYaw, lookPitch) {
      if (eng.lifecycle === 'alive') eng.pose.setAim(yaw, pitch, lookYaw, lookPitch);
    },
    setReaction(channel, joints, weight = 1) {
      assertValidWeight(weight, channel);
      if (eng.lifecycle === 'alive') eng.pose.reaction(channel).bind(joints, weight);
    },
    setReactionWeight(channel, weight) {
      assertValidWeight(weight, channel);
      if (eng.lifecycle === 'alive') eng.pose.reaction(channel).weight = weight;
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

const validateChild = (
  eng: Pick<LayerEngine, 'offhand' | 'anchors' | 'hostRig'>,
  socket: string,
  child: AshfoxActor,
): THREE.Object3D => {
  eng.offhand.bind(socket, child);
  return validateEquipBinding(
    eng.anchors,
    eng.hostRig,
    socket,
    readAshfoxArmorMeta(child.root, undefined, socket) ?? child.armor,
    child.anchors,
  );
};

const commitEquippedChild = (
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
  if (previous) previous.dispose();
  equipped.delete(socket);
  if (child) {
    mount.add(child.root);
    alignEquipNodeToMount(child.root, child.anchors);
    equipped.set(socket, child);
  }
  eng.colors.refresh();
};

/** Puts attached pieces back on the mounts the new template still has. */
function remountEquipped(eng: LayerEngine, saved: readonly [string, AshfoxActor][]): void {
  for (const [s, ch] of saved) {
    const survivingMount = Object.hasOwn(eng.anchors, s) ? eng.anchors[s] : undefined;
    if (survivingMount) {
      survivingMount.add(ch.root);
      alignEquipNodeToMount(ch.root, ch.anchors);
    } else {
      ch.dispose();
      eng.equipped.delete(s);
    }
  }
}

function uniqueDamageTemplate(matches: readonly AshfoxManifestAsset[]) {
  if (matches.length > 1) throw new Error('Ambiguous damage template');
  return matches[0];
}

export function createActorInstance(
  id: string,
  instance: AshfoxInstance,
  asset: AshfoxManifestAsset,
  hooks: AshfoxHooksDoc | undefined,
  { services, world, getManifest, baseUrl, spawnChild, onDispose }: AshfoxActorContext,
): AshfoxActor {
  requireSimulationModule();
  const root = instance.root;
  let lod = buildLodGroup(root);
  const eng: LayerEngine = {
    lifecycle: 'alive',
    travelScratch: createTravelScratch(),
    root,
    services,
    world,
    velocity: new THREE.Vector3(),
    sampled: new THREE.Vector3(),
    step: () => false,
    deliver: () => {},
    listeners: new Map(),
    clipCache: new Map(),
    vPos: new THREE.Vector3(),
    vDir: new THREE.Vector3(),
    ...bindActorSkeleton(root, instance.template, hooks, asset.rig),
    mixer: new THREE.AnimationMixer(root),
    cueOwner: {},
    generation: 0,
    actorTime: 0,
    gripRequested: false,
    equipped: new Map(),
    colors: new ChannelColors(() => channelTargets(root)),
  };
  const { equipped } = eng;
  const equipGen = createGenerationTracker();
  const damageGen = createGenerationTracker();
  let armorUnequipSeq = 0;
  let currentDamageState: AshfoxDamageStateKind =
    hooks?.damageState?.state ?? asset.damageState?.state ?? 'intact';
  let activeTemplate = instance.template;
  eng.motions = actorMotionBindings(eng, activeTemplate, asset);
  let furniture = structurePlayback(root, activeTemplate.animations);
  let animFrame = 0;

  const holdLodForLayers = (): void => {
    const anyNonLoop = eng.order.some(
      (key) => eng.layers[key]!.action !== null && !eng.layers[key]!.loop,
    );
    holdPosedLod(lod, eng.lifecycle === 'dying' || eng.lifecycle === 'dead' || anyNonLoop);
  };

  const enterDead = (): void => {
    eng.lifecycle = 'dead';
    holdPosedLod(lod, true);
  };

  const assertNotDisposed = (socket: string): void => {
    if (!eng.motions) {
      throw new AshfoxEquipError('equip.disposed', `Cannot equip onto disposed actor "${id}".`, {
        socket,
        hostRig: eng.hostRig?.contract,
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
    eng.motions!.clear();
    const saved = [...equipped.entries()];
    for (const [, ch] of saved) ch.root.removeFromParent();
    for (const ch of [...root.children]) {
      disposeClonedSkeletons(ch);
      root.remove(ch);
    }
    for (const ch of [...next.root.children]) root.add(ch);
    services.templates.release(activeTemplate);
    activeTemplate = next.template;
    furniture = structurePlayback(root, activeTemplate.animations);
    eng.mixer = new THREE.AnimationMixer(root);
    Object.assign(eng, bindings);
    eng.motions = actorMotionBindings(eng, activeTemplate, target);

    animFrame = 0;
    lod = buildLodGroup(root);
    holdLodForLayers();
    remountEquipped(eng, saved);
    applyPose(eng);
    bumpMotionEpoch(root);
    eng.colors.refresh();
  };

  eng.step = (dt, cameraOrPos) => {
    if (!eng.motions || !canUpdateActor(eng, dt)) return false;
    if (eng.lifecycle === 'dead' || eng.lifecycle === 'despawning') {
      if (advanceDeath(eng, eng.death!, dt)) actor.dispose();
      return false;
    }
    eng.actorTime += dt;
    const eye = cameraOrPos ? resolveWorldPos(cameraOrPos, CAM_SCRATCH) : undefined;
    furniture?.(eng.actorTime, eye);
    advanceLayers(eng, dt);
    poseActorFrame(eng, dt, eye, animFrame);
    animFrame++;
    return true;
  };
  eng.deliver = (dt) => {
    sampleRoot(eng, dt);
    drainActorCues(eng);
    for (const child of equipped.values()) actorEngines.get(child)!.deliver(dt);
    if (
      eng.lifecycle === 'dying' &&
      (!eng.layers.full.sourceClip ||
        (eng.layers.full.duration > 0 && eng.layers.full.time >= eng.layers.full.duration))
    ) {
      applyPose(eng);
      enterDead();
    }
  };
  const { colliders } = asset;
  const actor: AshfoxActor = {
    id,
    root,
    colors: eng.colors,
    get anchors() {
      return eng.anchors;
    },
    get rig() {
      return eng.hostRig;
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
      return eng.lifecycle;
    },
    get isDead() {
      return eng.lifecycle !== 'alive';
    },
    getAnchor: (name) => (Object.hasOwn(eng.anchors, name) ? eng.anchors[name] : undefined),
    getHitZone: (collider) =>
      eng.lifecycle === 'alive' ? eng.pose.hit(root, colliders?.hitzones, collider) : undefined,
    async setDamageState(nextState) {
      if (!eng.motions) return;
      const gen = damageGen.next('state');
      const meta = hooks?.damageState ?? asset.damageState;
      const manifest = await getManifest();
      if (!damageGen.isCurrent('state', gen)) return;
      const baseId = meta?.baseId ?? id.replace(/_(intact|damaged|destroyed)$/, '');
      const variantId = meta?.variants?.[nextState];
      const targets = manifest.assets.filter(
        (a) =>
          a.id === variantId ||
          (a.damageState?.baseId === baseId && a.damageState?.state === nextState) ||
          a.id === `${baseId}_${nextState}`,
      );
      const target = uniqueDamageTemplate(targets);
      const targetMeta = target?.damageState ?? (meta?.state === nextState ? meta : undefined);
      if (target?.model && target.id !== eng.motions.asset.id) {
        const next = await services.templates.instantiate(resolveRelUrl(target.model, baseUrl));
        if (!damageGen.isCurrent('state', gen)) {
          services.templates.release(next.template);
          return;
        }
        const nextRig = target.rig ?? eng.hostRig;
        let bindings: ReturnType<typeof bindActorSkeleton>;
        try {
          bindings = bindActorSkeleton(next.root, next.template, hooks, nextRig, equipped);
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
      emitEngineCue(eng, eng, {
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
        commitEquippedChild(eng, socket, validateChild(eng, socket, child), child);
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
            ? validateChild(eng, item.socket, item.child)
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
    ...actorPlayback(id, eng, holdLodForLayers),
    die(clipName, opts) {
      if (eng.lifecycle !== 'alive') return null;
      const { actions } = eng.motions!;
      const name = clipName ?? collapseAction(actions);
      const clip = name && requiredAction(actions, name, id);
      beginDeath(eng, opts);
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
      dropRootSample(eng);
      eng.pose.clear();
      furniture?.(null);
      furniture = undefined;
      clearActorLayers(eng);

      animFrame = 0;
      if (eng.lifecycle === 'alive') holdPosedLod(lod, false);
      bumpMotionEpoch(root);
    },
    update(dt, cameraOrPos) {
      if (dt === 0 || eng.step(dt, cameraOrPos)) eng.deliver(dt);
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
      eng.lifecycle = 'disposed';
      const { motions } = eng;
      if (!motions) return;
      eng.motions = undefined;
      eng.pose.clear();
      eng.colors.dispose();
      equipGen.invalidateAll();
      damageGen.invalidateAll();
      for (const ch of equipped.values()) ch.dispose();
      equipped.clear();
      clearActorLayers(eng);
      motions.clear();
      services.retireOwner(eng.cueOwner);
      services.feedback.impacts.release(root.uuid, 0);
      eng.world = undefined;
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
