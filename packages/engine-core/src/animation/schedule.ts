import { cleanZero } from '../math/vec3';
import type {
  ClipSpec,
  JointChannelKind,
  JointTrack,
  LayerSpec,
  MotionPose,
  RigJoint,
} from './contract';
import { collectCombatStepTransitions } from './combat';
import { trackKey } from './layerSample';
import type { prepareLayerEvaluator } from './layers';

const EPS = 1e-6;
const STEP_PRE_GAP_SEC = 0.0002;
const BAKE_CLEAN = { epsilon: 1e-6, decimals: 6 } as const;

const roundBakeTime = (t: number): number => cleanZero(t, BAKE_CLEAN);

export interface TransitionSchedule {
  readonly sampleTimes: readonly number[];
  readonly stepJumpsByChannel: ReadonlyMap<string, readonly number[]>;
  readonly trailingStepChannels: ReadonlySet<string>;
}

interface ScheduleBuilder {
  readonly times: Set<number>;
  readonly jumpTimes: Set<number>;
  readonly jumpsByChannel: Map<string, Set<number>>;
  readonly trailingStepChannels: Set<string>;
}

const addScheduleTime = (times: Set<number>, duration: number, t: number): void => {
  if (!Number.isFinite(t) || t < -EPS || t > duration + EPS) return;
  times.add(roundBakeTime(Math.max(0, Math.min(duration, t))));
};

const addChannelJump = (
  state: ScheduleBuilder,
  channelKey: string,
  duration: number,
  t: number,
): void => {
  if (!Number.isFinite(t) || t <= EPS || t > duration + EPS) return;
  const clamped = roundBakeTime(Math.min(duration, t));
  state.times.add(clamped);
  state.jumpTimes.add(clamped);
  const set = state.jumpsByChannel.get(channelKey) ?? new Set<number>();
  set.add(clamped);
  state.jumpsByChannel.set(channelKey, set);
};

const unmirrorTime = (
  layer: LayerSpec,
  tSrc: number,
  duration: number,
  loop: boolean,
): number | null => {
  if (layer.mirrorMode !== 'antiphase') return tSrc;
  if (loop && duration > EPS) return (((tSrc - 0.5 * duration) % duration) + duration) % duration;
  const shifted = tSrc - 0.5 * duration;
  return shifted >= -EPS && shifted <= duration + EPS ? Math.max(0, shifted) : null;
};

const collectTrackTransitions = (
  track: JointTrack,
  channelKey: string,
  layer: LayerSpec,
  useMirror: boolean,
  duration: number,
  loop: boolean,
  state: ScheduleBuilder,
): void => {
  const sorted = [...track.keys].sort((a, b) => a.time - b.time);
  const mapTime = (t: number): number | null =>
    useMirror ? unmirrorTime(layer, t, duration, loop) : t;
  for (let i = 0; i < sorted.length; i += 1) {
    const t = mapTime(sorted[i]!.time);
    if (t !== null) addScheduleTime(state.times, duration, t);
    if (i < sorted.length - 1 && sorted[i]!.curve?.kind === 'step') {
      const tNext = mapTime(sorted[i + 1]!.time);
      if (tNext !== null) addChannelJump(state, channelKey, duration, tNext);
    }
  }
  if (sorted.at(-1)?.curve?.kind === 'step') state.trailingStepChannels.add(channelKey);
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
  duration: number,
  state: ScheduleBuilder,
): void => {
  const poseKeys = layer.poseKeys;
  if (!poseKeys || poseKeys.length === 0) return;
  const sorted = [...poseKeys].sort((a, b) => a.time - b.time);
  for (const [field, prop] of POSE_FIELD_PROPS) {
    const filtered = sorted.filter((pk) => posesById.get(pk.poseId)?.joints[joint.id]?.[field]);
    if (filtered.length === 0) continue;
    const channelKey = trackKey(joint.id, prop);
    for (let i = 0; i < filtered.length; i += 1) {
      addScheduleTime(state.times, duration, filtered[i]!.time);
      if (i < filtered.length - 1 && filtered[i]!.curve?.kind === 'step') {
        addChannelJump(state, channelKey, duration, filtered[i + 1]!.time);
      }
    }
    if (filtered.at(-1)?.curve?.kind === 'step') state.trailingStepChannels.add(channelKey);
  }
};

const collectJointLayerTransitions = (
  layer: ReturnType<typeof prepareLayerEvaluator>['layers'][number],
  joint: RigJoint,
  posesById: ReadonlyMap<string, MotionPose>,
  duration: number,
  loop: boolean,
  state: ScheduleBuilder,
): void => {
  const props: readonly JointChannelKind[] = ['position', 'rotation', 'scale'];
  const hasOwn = props.some((p) => layer.tracksByKey.has(trackKey(joint.id, p)));
  const useMirror = !hasOwn && Boolean(joint.mirror) && Boolean(layer.spec.mirrorMode);
  const srcId = useMirror ? joint.mirror! : joint.id;
  for (const prop of props) {
    const track = layer.tracksByKey.get(trackKey(srcId, prop));
    if (track) {
      collectTrackTransitions(
        track,
        trackKey(joint.id, prop),
        layer.spec,
        useMirror,
        duration,
        loop,
        state,
      );
    }
  }
  collectPoseTransitions(layer.spec, joint, posesById, duration, state);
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
      collectJointLayerTransitions(layer, joint, evaluator.posesById, clip.duration, loop, state);
    }
  }
};

const applyCombatJumpToJoint = (
  jump: ReturnType<typeof collectCombatStepTransitions>['jumps'][number],
  joint: RigJoint,
  duration: number,
  state: ScheduleBuilder,
): void => {
  if (jump.jointId !== undefined && jump.jointId !== joint.id) return;
  if (jump.shakeTarget && joint.role !== 'root' && joint.role !== 'pelvis') return;
  const props = jump.property ? [jump.property] : joint.channels;
  for (const prop of props) {
    if (joint.channels.includes(prop)) {
      addChannelJump(state, trackKey(joint.id, prop), duration, jump.time);
    }
  }
};

const collectCombatSchedule = (clip: ClipSpec, state: ScheduleBuilder): void => {
  const combat = collectCombatStepTransitions(clip.combat, clip.duration, STEP_PRE_GAP_SEC);
  for (const t of combat.sampleTimes) addScheduleTime(state.times, clip.duration, t);
  for (const jump of combat.jumps) {
    for (const joint of clip.rig.joints) {
      applyCombatJumpToJoint(jump, joint, clip.duration, state);
    }
  }
};

/**
 * Prepares the unified bake sample schedule and per-channel STEP discontinuity times
 * across authored tracks, pose keys, mirrored layers, and combat operators.
 */
export const buildTransitionSchedule = (
  clip: ClipSpec,
  evaluator: ReturnType<typeof prepareLayerEvaluator>,
  uniformTimes: readonly number[],
): TransitionSchedule => {
  const state: ScheduleBuilder = {
    times: new Set<number>(uniformTimes),
    jumpTimes: new Set<number>(),
    jumpsByChannel: new Map<string, Set<number>>(),
    trailingStepChannels: new Set<string>(),
  };
  collectLayerTransitions(clip, evaluator, state);
  collectCombatSchedule(clip, state);
  for (const tJump of state.jumpTimes) {
    if (tJump > STEP_PRE_GAP_SEC) state.times.add(roundBakeTime(tJump - STEP_PRE_GAP_SEC));
  }
  const stepJumpsByChannel = new Map<string, readonly number[]>();
  for (const [key, set] of state.jumpsByChannel) {
    stepJumpsByChannel.set(
      key,
      [...set].sort((a, b) => a - b),
    );
  }
  return {
    sampleTimes: [...state.times].sort((a, b) => a - b),
    stepJumpsByChannel,
    trailingStepChannels: state.trailingStepChannels,
  };
};
