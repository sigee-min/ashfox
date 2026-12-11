import { cleanZero } from '../math/vec3';
import type {
  ClipSpec,
  JointChannelKind,
  JointTrack,
  LayerSpec,
  MotionPose,
  RigJoint,
} from './contract';
import { collectCombatTransitions, type CombatTransition } from './combat';
import { wrapLoopTime } from './curves';
import { ikLimbDependencies } from './ik';
import { mirrorTime, trackKey } from './layerSample';
import type { prepareLayerEvaluator } from './layers';
import type { RigJointIndex } from './rigIndex';

const EPS = 1e-6;
const SAMPLER_EPS = 1e-9;
const STEP_PRE_GAP_SEC = 0.0002;
/** Bake timestamps live on a 1 microsecond grid (six decimals). */
const GRID_PER_SEC = 1_000_000;
/** Grid points scanned on each side of a nominal transition to find its first new-side sample. */
const RESOLVE_RADIUS = 4;
const BAKE_CLEAN = { epsilon: 1e-6, decimals: 6 } as const;
const CHANNEL_PROPS: readonly JointChannelKind[] = ['position', 'rotation', 'scale'];

const roundBakeTime = (t: number): number => cleanZero(t, BAKE_CLEAN);

export interface TransitionSchedule {
  readonly sampleTimes: readonly number[];
  readonly stepJumpsByChannel: ReadonlyMap<string, readonly number[]>;
  readonly trailingStepChannels: ReadonlySet<string>;
}

interface ScheduleBuilder {
  readonly duration: number;
  readonly times: Set<number>;
  readonly jumpsByChannel: Map<string, Set<number>>;
  readonly trailingStepChannels: Set<string>;
}

/** A discontinuity located near `nominalTime`, with the evaluator's own post-transition side test. */
interface Transition {
  readonly nominalTime: number;
  readonly isAfter: (time: number) => boolean;
}

/**
 * The first bake-grid timestamp at which the evaluator reads the transition's new value.
 * Returns null when the transition lies at/before clip start or after clip end, and throws
 * when the evaluator's side cannot be resolved at microsecond bake precision.
 */
const resolveTransitionTime = (transition: Transition, duration: number): number | null => {
  const { nominalTime: nominal, isAfter } = transition;
  if (!Number.isFinite(nominal)) return null;
  const base = Math.max(0, Math.round(nominal * GRID_PER_SEC) - RESOLVE_RADIUS);
  const first = roundBakeTime(base / GRID_PER_SEC);
  if (first > duration + SAMPLER_EPS) return null;
  if (isAfter(first)) {
    if (base === 0) return null;
    throw new Error(
      `Bake transition near ${nominal}s cannot be resolved at microsecond precision.`,
    );
  }
  for (let step = 1; step <= 2 * RESOLVE_RADIUS; step += 1) {
    const t = roundBakeTime((base + step) / GRID_PER_SEC);
    if (t > duration + SAMPLER_EPS) return null;
    if (isAfter(t)) return t;
  }
  throw new Error(`Bake transition near ${nominal}s cannot be resolved at microsecond precision.`);
};

const addScheduleTime = (state: ScheduleBuilder, t: number): void => {
  if (!Number.isFinite(t) || t < -EPS || t > state.duration + EPS) return;
  state.times.add(roundBakeTime(Math.max(0, Math.min(state.duration, t))));
};

const addChannelJump = (state: ScheduleBuilder, channelKey: string, t: number): void => {
  if (t <= 0) return;
  state.times.add(t);
  const set = state.jumpsByChannel.get(channelKey) ?? new Set<number>();
  set.add(t);
  state.jumpsByChannel.set(channelKey, set);
};

/** Clip-time view of one source track as a layer channel reads it (possibly mirrored). */
interface TrackClock {
  /** Nominal clip time at which the channel reads source time `k`, or null if never. */
  readonly clipTimeOf: (k: number) => number | null;
  /** Source time the channel's sampler compares keys against at clip time `t`. */
  readonly sourceTimeAt: (t: number) => number;
  readonly antiphaseLoop: boolean;
}

const trackClock = (
  layer: LayerSpec,
  useMirror: boolean,
  duration: number,
  loop: boolean,
): TrackClock => {
  const wrapSampler = (t: number): number =>
    loop && duration > SAMPLER_EPS ? wrapLoopTime(t, duration, SAMPLER_EPS) : t;
  const antiphase = useMirror && layer.mirrorMode === 'antiphase';
  const sourceTimeAt = (t: number): number =>
    wrapSampler(useMirror ? mirrorTime(layer, t, duration, loop) : t);
  if (!antiphase) return { clipTimeOf: (k) => k, sourceTimeAt, antiphaseLoop: false };
  const half = 0.5 * duration;
  if (!loop) {
    return {
      clipTimeOf: (k) => (k - half > 0 ? k - half : null),
      sourceTimeAt,
      antiphaseLoop: false,
    };
  }
  return {
    clipTimeOf: (k) => (k >= half ? k - half : k + half),
    sourceTimeAt,
    antiphaseLoop: true,
  };
};

const sameKeyValue = (a: JointTrack['keys'][number], b: JointTrack['keys'][number]): boolean =>
  a.value.every((v, i) => v === b.value[i]);

const addResolvedJump = (
  state: ScheduleBuilder,
  channelKey: string,
  transition: Transition,
): void => {
  const t = resolveTransitionTime(transition, state.duration);
  if (t !== null) addChannelJump(state, channelKey, t);
};

/** The sampler reads key `k`'s new segment once its source time reaches `k`. */
const sourceKeyTransition = (clock: TrackClock, nominalTime: number, k: number): Transition => ({
  nominalTime,
  isAfter: (time) => clock.sourceTimeAt(time) >= k,
});

type AuthoredKey = { readonly time: number; readonly curve?: { readonly kind: string } };

/** Schedules every key time and the jump into each key that follows a STEP key. */
const collectStepKeyJumps = (
  sorted: readonly AuthoredKey[],
  channelKey: string,
  clock: TrackClock,
  state: ScheduleBuilder,
): void => {
  for (let i = 0; i < sorted.length; i += 1) {
    const k = sorted[i]!.time;
    const nominal = clock.clipTimeOf(k);
    if (nominal === null) continue;
    addScheduleTime(state, nominal);
    if (i === 0 || sorted[i - 1]!.curve?.kind !== 'step') continue;
    // A mirrored loop never reads source time `duration`; its seam owns that change.
    if (clock.antiphaseLoop && k >= state.duration - SAMPLER_EPS) continue;
    addResolvedJump(state, channelKey, sourceKeyTransition(clock, nominal, k));
  }
  if (sorted.at(-1)?.curve?.kind === 'step') state.trailingStepChannels.add(channelKey);
};

const collectTrackTransitions = (
  track: JointTrack,
  channelKey: string,
  clock: TrackClock,
  state: ScheduleBuilder,
): void => {
  const sorted = [...track.keys].sort((a, b) => a.time - b.time);
  collectStepKeyJumps(sorted, channelKey, clock, state);
  const first = sorted[0];
  const last = sorted.at(-1);
  if (!clock.antiphaseLoop || !first || !last || sameKeyValue(first, last)) return;
  // The source wraps from its held end value back to its start at clip time duration/2.
  const half = 0.5 * state.duration;
  addResolvedJump(state, channelKey, {
    nominalTime: half,
    isAfter: (time) => clock.sourceTimeAt(time) < half,
  });
};

const POSE_FIELD_PROPS = [
  ['position', 'position'],
  ['rotationDeg', 'rotation'],
  ['scale', 'scale'],
] as const;

const collectPoseTransitions = (
  layer: LayerSpec,
  joint: RigJoint,
  posesById: ReadonlyMap<string, MotionPose>,
  clock: TrackClock,
  state: ScheduleBuilder,
): void => {
  const poseKeys = layer.poseKeys;
  if (!poseKeys || poseKeys.length === 0) return;
  const sorted = [...poseKeys].sort((a, b) => a.time - b.time);
  for (const [field, prop] of POSE_FIELD_PROPS) {
    const filtered = sorted.filter((pk) => posesById.get(pk.poseId)?.joints[joint.id]?.[field]);
    if (filtered.length > 0) {
      collectStepKeyJumps(filtered, trackKey(joint.id, prop), clock, state);
    }
  }
};

const collectJointLayerTransitions = (
  layer: ReturnType<typeof prepareLayerEvaluator>['layers'][number],
  joint: RigJoint,
  posesById: ReadonlyMap<string, MotionPose>,
  loop: boolean,
  state: ScheduleBuilder,
): void => {
  const hasOwn = CHANNEL_PROPS.some((p) => layer.tracksByKey.has(trackKey(joint.id, p)));
  const useMirror = !hasOwn && Boolean(joint.mirror) && Boolean(layer.spec.mirrorMode);
  const srcId = useMirror ? joint.mirror! : joint.id;
  const clock = trackClock(layer.spec, useMirror, state.duration, loop);
  for (const prop of CHANNEL_PROPS) {
    const track = layer.tracksByKey.get(trackKey(srcId, prop));
    if (track) collectTrackTransitions(track, trackKey(joint.id, prop), clock, state);
  }
  const poseClock = trackClock(layer.spec, false, state.duration, loop);
  collectPoseTransitions(layer.spec, joint, posesById, poseClock, state);
};

const collectLayerTransitions = (
  clip: ClipSpec,
  evaluator: ReturnType<typeof prepareLayerEvaluator>,
  state: ScheduleBuilder,
): void => {
  const loop = clip.loop === 'loop';
  for (const layer of evaluator.layers) {
    if (layer.weight === 0) continue;
    for (const joint of clip.rig.joints) {
      if (layer.maskSet !== null && !layer.maskSet.has(joint.id)) continue;
      collectJointLayerTransitions(layer, joint, evaluator.posesById, loop, state);
    }
  }
};

const combatTargetsJoint = (transition: CombatTransition, joint: RigJoint): boolean => {
  if (transition.jointId !== undefined) return transition.jointId === joint.id;
  if (transition.shakeTarget) return joint.role === 'root' || joint.role === 'pelvis';
  return true;
};

const addCombatJump = (
  joint: RigJoint,
  transition: CombatTransition,
  t: number,
  state: ScheduleBuilder,
): void => {
  if (!combatTargetsJoint(transition, joint)) return;
  const props = transition.property ? [transition.property] : joint.channels;
  for (const prop of props) {
    if (joint.channels.includes(prop)) addChannelJump(state, trackKey(joint.id, prop), t);
  }
};

const collectCombatSchedule = (clip: ClipSpec, state: ScheduleBuilder): void => {
  for (const transition of collectCombatTransitions(clip.combat)) {
    const t = resolveTransitionTime(transition, state.duration);
    if (t === null) continue;
    for (const joint of clip.rig.joints) addCombatJump(joint, transition, t, state);
  }
};

const jointJumpTimes = (state: ScheduleBuilder, jointIds: readonly string[]): Set<number> => {
  const times = new Set<number>();
  for (const jointId of jointIds) {
    for (const prop of CHANNEL_PROPS) {
      for (const t of state.jumpsByChannel.get(trackKey(jointId, prop)) ?? []) times.add(t);
    }
  }
  return times;
};

/**
 * IK rewrites limb rotations from the world pose of their inputs, so any input jump (for
 * example an authored STEP on the hip during a planted-foot lock) is a jump of the solved
 * rotations too. Limbs propagate in solve order so a limb reads earlier solved outputs.
 */
const propagateIkTransitions = (
  clip: ClipSpec,
  rigIndex: RigJointIndex,
  state: ScheduleBuilder,
): void => {
  for (const limb of clip.rig.ikLimbs ?? []) {
    const deps = ikLimbDependencies(rigIndex, limb);
    if (!deps) continue;
    const inputJumps = jointJumpTimes(state, deps.inputs);
    for (const jointId of deps.outputs) {
      for (const t of inputJumps) addChannelJump(state, trackKey(jointId, 'rotation'), t);
    }
  }
};

/**
 * Prepares the unified bake sample schedule and per-channel discontinuity times across
 * authored tracks, pose keys, mirrored layers (including the antiphase loop seam), combat
 * operators and IK-solved outputs. Every jump time is the first bake-grid sample on the
 * evaluator's post-transition side, paired with a pre-transition sample `STEP_PRE_GAP_SEC`
 * earlier.
 */
export const buildTransitionSchedule = (
  clip: ClipSpec,
  evaluator: ReturnType<typeof prepareLayerEvaluator>,
  rigIndex: RigJointIndex,
  uniformTimes: readonly number[],
): TransitionSchedule => {
  const state: ScheduleBuilder = {
    duration: clip.duration,
    times: new Set<number>(uniformTimes),
    jumpsByChannel: new Map<string, Set<number>>(),
    trailingStepChannels: new Set<string>(),
  };
  collectLayerTransitions(clip, evaluator, state);
  collectCombatSchedule(clip, state);
  propagateIkTransitions(clip, rigIndex, state);
  const stepJumpsByChannel = new Map<string, readonly number[]>();
  for (const [key, set] of state.jumpsByChannel) {
    const jumps = [...set].sort((a, b) => a - b);
    stepJumpsByChannel.set(key, jumps);
    for (const tJump of jumps) {
      if (tJump > STEP_PRE_GAP_SEC) state.times.add(roundBakeTime(tJump - STEP_PRE_GAP_SEC));
    }
  }
  return {
    sampleTimes: [...state.times].sort((a, b) => a - b),
    stepJumpsByChannel,
    trailingStepChannels: state.trailingStepChannels,
  };
};
