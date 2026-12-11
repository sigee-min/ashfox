import { compareText } from '@ashfox/internal-contracts';
import { deepFreeze } from '../immutable';
import { add3, cleanZero, mul3 } from '../math/vec3';
import type {
  BakedChannel,
  BakedClip,
  ClipSpec,
  CueEvent,
  JointChannelKind,
  RigJoint,
  SecondarySpec,
} from './contract';
import type { Vec3 } from '../model/identity';
import {
  decimateBakedQuatChannel,
  decimateBakedVec3Channel,
  decimateQuatSamples,
  decimateVec3Samples,
} from './bakeDecimate';
import { evaluateCombatForJoint, evaluateHitstop } from './combat';
import { applyIkLimbPass } from './ik';
import { trackKey } from './layerSample';
import {
  evaluateLayerStack,
  prepareLayerEvaluator,
  resolveLimbConstraints,
  type EvaluatedJointTransform,
} from './layers';
import { sampleBakedQuatChannel } from './numericChannel';
import { IDENTITY_QUAT, mulQuat } from './quat';
import { buildRigJointIndex, computeWorldTransforms, type RigJointIndex } from './rigIndex';
import { buildTransitionSchedule, type TransitionSchedule } from './schedule';
import { SPRING_SUBSTEP_HZ, solveSecondaryChain, type SecondaryJointInput } from './spring';

export { decimateQuatSamples, decimateVec3Samples };

const BAKE_CLEAN = { epsilon: 1e-6, decimals: 6 } as const;
const roundBakeTime = (t: number): number => cleanZero(t, BAKE_CLEAN);

interface SampledFrame {
  readonly time: number;
  readonly pose: Record<string, EvaluatedJointTransform>;
}

const applySecondaryPass = (
  frames: SampledFrame[],
  clip: ClipSpec,
  spec: SecondarySpec,
  rigIndex: RigJointIndex,
  uniformTimes: readonly number[],
): void => {
  const chainJointIds =
    spec.targetKind === 'chain'
      ? (clip.rig.chains?.find((c) => c.id === spec.targetId)?.joints ?? [])
      : [spec.targetId];
  const joints = chainJointIds
    .map((id) => rigIndex.byId.get(id))
    .filter((j): j is RigJoint => j !== undefined);
  if (joints.length === 0) return;

  const frameByTime = new Map(frames.map((frame) => [frame.time, frame]));
  const uniformFrames = uniformTimes.map((t) => frameByTime.get(t)!);
  const rootJoint = joints[0]!;
  const parentSamples = uniformFrames.map((frame) => {
    const world = computeWorldTransforms(rigIndex, frame.pose);
    const parentWorld = rootJoint.parentId ? world.get(rootJoint.parentId) : undefined;
    return {
      time: frame.time,
      worldPos: parentWorld?.pos ?? [0, 0, 0],
      worldQuat: parentWorld?.quat ?? IDENTITY_QUAT,
    };
  });

  const jointInputs: SecondaryJointInput[] = joints.map((joint) => ({
    jointId: joint.id,
    restRotation: joint.restRotation,
    limits: joint.limits,
    targetLocalQuats: uniformFrames.map((f) => f.pose[joint.id]?.rotation ?? joint.restRotation),
  }));

  const solvedChannels = solveSecondaryChain({
    spec,
    joints: jointInputs,
    parentSamples,
    duration: clip.duration,
    loop: clip.loop === 'loop',
  });

  for (const ch of solvedChannels) {
    const rest = rigIndex.byId.get(ch.jointId)?.restRotation ?? IDENTITY_QUAT;
    for (const frame of frames) {
      const q = sampleBakedQuatChannel(ch, frame.time, rest);
      frame.pose[ch.jointId] = { ...frame.pose[ch.jointId]!, rotation: q };
    }
  }
};

const dedupeAndSortCues = (cues: readonly CueEvent[]): readonly CueEvent[] => {
  const seen = new Set<string>();
  const unique: CueEvent[] = [];
  const sorted = [...cues].sort(
    (a, b) => a.time - b.time || compareText(a.kind, b.kind) || compareText(a.name, b.name),
  );
  for (const cue of sorted) {
    const key = `${cue.time.toFixed(6)}:${cue.kind}:${cue.name}:${cue.anchor ?? ''}`;
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push({ ...cue, time: cleanZero(cue.time, BAKE_CLEAN) });
  }
  return unique;
};

const sampleBaseFrames = (
  clip: ClipSpec,
  evaluator: ReturnType<typeof prepareLayerEvaluator>,
  sampleTimes: readonly number[],
): SampledFrame[] => {
  const frames: SampledFrame[] = [];
  for (const t of sampleTimes) {
    const hit = evaluateHitstop(clip.combat?.hitstops, t);
    const basePose = evaluateLayerStack(evaluator, hit.evalTime);
    const mutablePose: Record<string, EvaluatedJointTransform> = {};
    for (const j of clip.rig.joints) mutablePose[j.id] = basePose[j.id]!;
    frames.push({ time: t, pose: mutablePose });
  }
  return frames;
};

const applyCombatPass = (frames: SampledFrame[], clip: ClipSpec): void => {
  for (const frame of frames) {
    const hit = evaluateHitstop(clip.combat?.hitstops, frame.time);
    for (const j of clip.rig.joints) {
      const mod = evaluateCombatForJoint(clip.combat, j.id, frame.time);
      const curr = frame.pose[j.id]!;
      const applyShake =
        hit.frozen &&
        (hit.shakeJointId !== undefined
          ? hit.shakeJointId === j.id
          : j.role === 'root' || j.role === 'pelvis');
      const shake: Vec3 = applyShake ? hit.shakeOffset : [0, 0, 0];
      frame.pose[j.id] = {
        position: add3(curr.position, add3(mod.positionOffset, shake)),
        rotation: mulQuat(curr.rotation, mod.rotationDelta),
        scale: mul3(curr.scale, mod.scaleMultiplier),
      };
    }
  }
};

const bakeJointChannels = (
  joint: RigJoint,
  frames: readonly SampledFrame[],
  schedule: TransitionSchedule,
): BakedChannel[] => {
  const channels: BakedChannel[] = [];
  const jumpsFor = (prop: JointChannelKind): readonly number[] =>
    schedule.stepJumpsByChannel.get(trackKey(joint.id, prop)) ?? [];
  const trailingFor = (prop: JointChannelKind): boolean =>
    schedule.trailingStepChannels.has(trackKey(joint.id, prop));
  if (joint.channels.includes('position')) {
    channels.push({
      jointId: joint.id,
      property: 'position',
      keys: decimateBakedVec3Channel(
        frames.map((f) => ({ time: f.time, val: f.pose[joint.id]!.position })),
        jumpsFor('position'),
        trailingFor('position'),
      ),
    });
  }
  if (joint.channels.includes('rotation')) {
    channels.push({
      jointId: joint.id,
      property: 'rotation',
      keys: decimateBakedQuatChannel(
        frames.map((f) => ({ time: f.time, val: f.pose[joint.id]!.rotation })),
        jumpsFor('rotation'),
        trailingFor('rotation'),
      ),
    });
  }
  if (joint.channels.includes('scale')) {
    channels.push({
      jointId: joint.id,
      property: 'scale',
      keys: decimateBakedVec3Channel(
        frames.map((f) => ({ time: f.time, val: f.pose[joint.id]!.scale })),
        jumpsFor('scale'),
        trailingFor('scale'),
      ),
    });
  }
  return channels;
};

/**
 * Full 120Hz deterministic Animation pipeline:
 * Layer Stack -> IK & Foot-Lock -> RK4 Secondary Physics -> Combat Ops -> Quat RDP Bake + Cues.
 * A rig IK limb with `footLockWindows: []` explicitly enables ground correction; a limb
 * without `footLockWindows` supplies geometry for active gait layers only.
 */
export const bakeClip = (clip: ClipSpec): BakedClip => {
  const totalSteps = Math.max(2, Math.round(Math.max(0.05, clip.duration) * SPRING_SUBSTEP_HZ));
  const uniformTimes = Array.from({ length: totalSteps + 1 }, (_, i) =>
    i === totalSteps
      ? clip.duration
      : Math.min(clip.duration, roundBakeTime((i / totalSteps) * clip.duration)),
  );
  const evaluator = prepareLayerEvaluator(clip);
  const rigIndex = buildRigJointIndex(clip.rig.joints);
  const schedule = buildTransitionSchedule(clip, evaluator, rigIndex, uniformTimes);
  const frames = sampleBaseFrames(clip, evaluator, schedule.sampleTimes);

  for (const limb of clip.rig.ikLimbs ?? []) {
    applyIkLimbPass(frames, clip, limb, resolveLimbConstraints(evaluator, limb), rigIndex);
  }
  for (const sec of clip.secondaries ?? []) {
    applySecondaryPass(frames, clip, sec, rigIndex, uniformTimes);
  }
  applyCombatPass(frames, clip);

  const sortedJoints = [...clip.rig.joints].sort((a, b) => compareText(a.id, b.id));
  const channels = sortedJoints.flatMap((j) => bakeJointChannels(j, frames, schedule));

  return deepFreeze({
    id: clip.id,
    name: clip.name,
    duration: clip.duration,
    fps: clip.fps,
    loop: clip.loop,
    loopMode: clip.loopMode ?? clip.loop,
    channels,
    cues: dedupeAndSortCues([...(clip.cues ?? []), ...evaluator.gaitCues]),
    sampledFrames: frames.length,
  });
};
