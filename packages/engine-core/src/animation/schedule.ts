import { TRANSFORM_CHANNELS } from '../model/motion';
import { ASSET_BUDGET } from '../compiler/program/asset/ir';
import { SPRING_SUBSTEP_HZ } from './spring';
import { cleanZero } from '../math/vec3';
import type { ClipSpec, LayerSpec, MotionPose, RigJoint } from './contract';
import { collectCombatTransitions, evaluateHitstop, type CombatTransition } from './combat';
import { ikLimbDependencies } from './ik';
import { isRootOrHipsRole, resolveTrackSource, sampleLayerTracks, trackKey } from './layerSample';
import type { prepareLayerEvaluator } from './layers';
import { quatAngleDeg } from './quat';
import type { RigJointIndex } from './rigIndex';
import { MotionTimingError, previousTime, trackClock, type TrackClock } from './timing';

const STEP_PRE_GAP_SEC = 0.0002;
const BAKE_CLEAN = { epsilon: 1e-6, decimals: 6 } as const;

const roundBakeTime = (t: number): number => cleanZero(t, BAKE_CLEAN);

export class MotionBakeBudgetError extends Error {}

export interface TransitionSchedule {
  readonly uniformTimes: readonly number[];
  readonly sampleTimes: readonly number[];
  readonly stepJumpsByChannel: ReadonlyMap<string, readonly number[]>;
  readonly trailingStepChannels: ReadonlySet<string>;
}

interface ScheduleBuilder {
  readonly duration: number;
  readonly frozenAt: (time: number) => boolean;
  readonly maxTimes: number;
  readonly times: Set<number>;
  readonly jumpsByChannel: Map<string, Set<number>>;
  readonly trailingStepChannels: Set<string>;
}

const addScheduleTime = (state: ScheduleBuilder, t: number): void => {
  if (!Number.isFinite(t) || t < 0 || t > state.duration || state.times.has(t)) return;
  if (state.times.size >= state.maxTimes) {
    throw new MotionBakeBudgetError(
      `Motion bake exceeds ${ASSET_BUDGET.motionJointSamples} joint samples (at most ${state.maxTimes} distinct times for this rig).`,
    );
  }
  state.times.add(t);
};

// Preserve the spring solver's grid, including repeated rounded times, while charging
// only distinct frames. Generate incrementally so even a large grid fails early.
const collectUniformTimes = (state: ScheduleBuilder): number[] => {
  const { duration } = state;
  const steps = Math.max(2, Math.round(Math.max(0.05, duration) * SPRING_SUBSTEP_HZ));
  if (!Number.isFinite(steps)) throw new MotionBakeBudgetError('Motion bake grid is not finite.');
  const times: number[] = [];
  for (let i = 0; i <= steps; i += 1) {
    const t = i === steps ? duration : Math.min(duration, roundBakeTime((i / steps) * duration));
    addScheduleTime(state, t);
    times.push(t);
  }
  return times;
};

const addChannelJump = (state: ScheduleBuilder, channelKey: string, t: number): void => {
  if (!Number.isFinite(t) || t <= 0 || t > state.duration) return;
  addScheduleTime(state, t);
  const set = state.jumpsByChannel.get(channelKey) ?? new Set<number>();
  set.add(t);
  state.jumpsByChannel.set(channelKey, set);
};

type AuthoredKey = { readonly time: number; readonly curve?: { readonly kind: string } };

/** Schedules every key time and the jump into each key that follows a STEP key. */
const collectStepKeyJumps = (
  sorted: readonly AuthoredKey[],
  channelKey: string,
  clock: TrackClock,
  state: ScheduleBuilder,
): void => {
  const sourcesByTime = new Map<number, number>();
  for (let i = 0; i < sorted.length; i += 1) {
    const sourceTime = sorted[i]!.time;
    for (const t of clock.keyTimes(sourceTime)) {
      const previous = sourcesByTime.get(t);
      if (previous !== undefined && previous !== sourceTime) {
        throw new MotionTimingError(
          `Authored keys on ${channelKey} at ${previous}s and ${sourceTime}s collapse at ${t}s.`,
        );
      }
      sourcesByTime.set(t, sourceTime);
      addScheduleTime(state, t);
      if (i > 0 && sorted[i - 1]!.curve?.kind === 'step' && !state.frozenAt(t)) {
        addChannelJump(state, channelKey, t);
      }
    }
  }
  if (sorted.at(-1)?.curve?.kind === 'step') state.trailingStepChannels.add(channelKey);
};

const collectSeamJumps = (
  layer: ReturnType<typeof prepareLayerEvaluator>['layers'][number],
  joint: RigJoint,
  seam: number,
  state: ScheduleBuilder,
): void => {
  addScheduleTime(state, seam);
  if (state.frozenAt(seam)) return;
  const before = sampleLayerTracks(layer, joint, previousTime(seam));
  const after = sampleLayerTracks(layer, joint, seam);
  for (const prop of ['position', 'scale'] as const) {
    if (before[prop].some((v, i) => Math.abs(v - after[prop][i]!) > 1e-8)) {
      addChannelJump(state, trackKey(joint.id, prop), seam);
    }
  }
  if (quatAngleDeg(before.rotation, after.rotation) > 1e-4) {
    addChannelJump(state, trackKey(joint.id, 'rotation'), seam);
  }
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
  const { sourceId, antiphase } = resolveTrackSource(layer, joint);
  const clock = trackClock(state.duration, loop, antiphase);
  for (const prop of TRANSFORM_CHANNELS) {
    const track = layer.tracksByKey.get(trackKey(sourceId, prop));
    if (track) {
      const sorted = [...track.keys].sort((a, b) => a.time - b.time);
      collectStepKeyJumps(sorted, trackKey(joint.id, prop), clock, state);
    }
  }
  if (clock.seam !== null) collectSeamJumps(layer, joint, clock.seam, state);
  const poseClock = trackClock(state.duration, loop);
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
  if (transition.shakeTarget) return isRootOrHipsRole(joint.role);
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
    for (const joint of clip.rig.joints) addCombatJump(joint, transition, transition.time, state);
  }
};

const jointJumpTimes = (state: ScheduleBuilder, jointIds: readonly string[]): Set<number> => {
  const times = new Set<number>();
  for (const jointId of jointIds) {
    for (const prop of TRANSFORM_CHANNELS) {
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
 * operators and IK-solved outputs. Jump times preserve the evaluator's exact boundaries,
 * independent of the uniform sample grid, with a nearby pre-transition sample.
 */
export const buildTransitionSchedule = (
  clip: ClipSpec,
  evaluator: ReturnType<typeof prepareLayerEvaluator>,
  rigIndex: RigJointIndex,
): TransitionSchedule => {
  const state: ScheduleBuilder = {
    duration: clip.duration,
    frozenAt: (time) => evaluateHitstop(clip.combat?.hitstops, time).frozen,
    maxTimes: Math.floor(ASSET_BUDGET.motionJointSamples / Math.max(1, clip.rig.joints.length)),
    times: new Set<number>(),
    jumpsByChannel: new Map<string, Set<number>>(),
    trailingStepChannels: new Set<string>(),
  };
  const uniformTimes = collectUniformTimes(state);
  if (clip.source && clip.source.kind !== 'flight')
    for (const load of clip.source.loads) {
      addScheduleTime(state, load.start * clip.duration);
      addScheduleTime(state, load.end * clip.duration);
    }
  collectLayerTransitions(clip, evaluator, state);
  collectCombatSchedule(clip, state);
  propagateIkTransitions(clip, rigIndex, state);
  const stepJumpsByChannel = new Map<string, readonly number[]>();
  for (const [key, set] of state.jumpsByChannel) {
    const jumps = [...set].sort((a, b) => a - b);
    stepJumpsByChannel.set(key, jumps);
    for (const tJump of jumps) {
      if (tJump > STEP_PRE_GAP_SEC) addScheduleTime(state, roundBakeTime(tJump - STEP_PRE_GAP_SEC));
    }
  }
  return {
    uniformTimes,
    sampleTimes: [...state.times].sort((a, b) => a - b),
    stepJumpsByChannel,
    trailingStepChannels: state.trailingStepChannels,
  };
};
