import { loadedTravel, bendChain } from './loadedTravel';
import { bakeFlight, bakeTravel, deriveContactTravel } from './contactTravel';
import { compareText } from '@ashfox/internal-contracts';
import { deepFreeze } from '../immutable';
import { add3, mul3 } from '../math/vec3';
import type {
  BakedChannel,
  BakedClip,
  ClipSpec,
  JointChannelKind,
  RigJoint,
  SecondarySpec,
} from './contract';
import type { Vec3 } from '../model/identity';
import { normalizeMotionCues } from '../model/motion';
import {
  decimateBakedQuatChannel,
  decimateBakedVec3Channel,
  decimateQuatSamples,
  decimateVec3Samples,
} from './bakeDecimate';
import { evaluateCombatForJoint, evaluateHitstop } from './combat';
import { buildFootLockGateSpecs, type FootLockGateSpec } from './footLock';
import { applyIkPass } from './ik';
import { isRootOrHipsRole, trackKey } from './layerSample';
import {
  evaluateLayerStack,
  prepareLayerEvaluator,
  resolveLimbConstraints,
  type EvaluatedJointTransform,
} from './layers';
import { prepareBakedQuatChannel } from './numericChannel';
import { IDENTITY_QUAT, mulQuat, quatFromAxisAngle } from './quat';
import { buildRigJointIndex, computeWorldTransforms, type RigJointIndex } from './rigIndex';
import { buildTransitionSchedule, type TransitionSchedule } from './schedule';
import { solveSecondaryChain, type SecondaryJointInput } from './spring';

export { decimateQuatSamples, decimateVec3Samples };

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
    const sampleQuat = prepareBakedQuatChannel(ch, rest);
    for (const frame of frames) {
      const q = sampleQuat(frame.time);
      frame.pose[ch.jointId] = { ...frame.pose[ch.jointId]!, rotation: q };
    }
  }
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
        (hit.shakeJointId !== undefined ? hit.shakeJointId === j.id : isRootOrHipsRole(j.role));
      const shake: Vec3 = applyShake ? hit.shakeOffset : [0, 0, 0];
      frame.pose[j.id] = {
        position: add3(curr.position, add3(mod.positionOffset, shake)),
        rotation: mulQuat(curr.rotation, mod.rotationDelta),
        scale: mul3(curr.scale, mod.scaleMultiplier),
      };
    }
  }
};

const IK_ANGLE_TOL_DEG = 0.0005;
const IK_POS_TOL = 1e-5;

const bakeJointChannels = (
  joint: RigJoint,
  frames: readonly SampledFrame[],
  schedule: TransitionSchedule,
  ikLocked: boolean,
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
        ikLocked ? IK_POS_TOL : undefined,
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
        ikLocked ? IK_ANGLE_TOL_DEG : undefined,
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

function resolveTravel(
  evaluator: ReturnType<typeof prepareLayerEvaluator>,
  entries: Parameters<typeof applyIkPass>[2],
  frames: SampledFrame[],
  rig: RigJointIndex,
) {
  const { clip, gaitRig } = evaluator;
  const layers = evaluator.layers.filter((l) => l.gait && l.weight > 0);
  const gait = layers.length === 1 && layers[0]!.weight === 1 ? layers[0]!.gait : null;
  const explicit = !layers.length;
  const supports = entries.flatMap(({ limb, constraints }) => {
    const support = constraints.find((c) => c.kind === (explicit ? 'explicit' : 'gait'));
    if (!support) return [];
    if (support.kind === 'gait') return [[limb.endEffectorId, support.windows] as const];
    // Point locks affect the sampled pose but occupy no time in stance.
    const windows = support.windows.filter(({ start, end }) => start < end);
    return windows.length ? [[limb.endEffectorId, windows] as const] : [];
  });
  const contacts = Object.fromEntries(supports);
  if (explicit && !clip.source && supports.length)
    return bakeTravel(
      [0, 1].map((phase) => ({ phase, translation: [0, 0, 0], radians: 0 })),
      clip.duration,
      contacts,
    );
  const resolved =
    gait && gaitRig && supports.length === Object.keys(gait.footContacts).length
      ? deriveContactTravel(gait, clip.duration, contacts)
      : undefined;
  const source = clip.source;
  if (!source) return resolved;
  if (resolved || (layers.length && (!gait || source.kind !== 'flight')))
    throw new RangeError('Conflicting travel sources.');
  if (source.kind === 'flight') return bakeFlight(source.keys, clip.duration, contacts);
  if (source.kind === 'chain') bendChain(source, frames, rig, clip.duration);
  return loadedTravel(source, frames, rig, clip.duration);
}

/**
 * Full 120Hz deterministic Animation pipeline returning both the baked clip and its resolved
 * foot-lock gate specs so lowering verifies final clips without re-running gait/rest FK.
 */
export const bakeClipWithFootLockSpecs = (
  clip: ClipSpec,
): {
  readonly baked: BakedClip;
  readonly footLockSpecs: readonly FootLockGateSpec[];
} => {
  const evaluator = prepareLayerEvaluator(clip);
  const rigIndex = buildRigJointIndex(clip.rig.joints);
  const schedule = buildTransitionSchedule(clip, evaluator, rigIndex);
  const frames = sampleBaseFrames(clip, evaluator, schedule.sampleTimes);

  const entries = (clip.rig.ikLimbs ?? []).map((limb) => ({
    limb,
    constraints: resolveLimbConstraints(evaluator, limb),
  }));
  const footLockSpecs = entries.length ? buildFootLockGateSpecs(rigIndex, entries) : [];
  const ikLocked = applyIkPass(frames, clip, entries, rigIndex);
  // Turn the tucked pose around the hips only in free flight, after ground-space IK.
  for (const layer of evaluator.layers) {
    const roll = layer.gait?.roll;
    if (!roll || layer.weight !== 1 || clip.source?.kind !== 'flight') continue;
    for (const frame of frames) {
      const phase = (frame.time / clip.duration - roll.start) / (roll.end - roll.start);
      if (phase <= 0 || phase >= 1) continue;
      const pose = frame.pose[roll.joint]!;
      const angle = -2 * Math.PI * phase * phase * (3 - 2 * phase);
      frame.pose[roll.joint] = {
        ...pose,
        rotation: mulQuat(quatFromAxisAngle([1, 0, 0], angle), pose.rotation),
      };
    }
  }
  for (const sec of clip.secondaries ?? []) {
    applySecondaryPass(frames, clip, sec, rigIndex, schedule.uniformTimes);
  }
  applyCombatPass(frames, clip);
  const travel = resolveTravel(evaluator, entries, frames, rigIndex);

  const sortedJoints = [...clip.rig.joints].sort((a, b) => compareText(a.id, b.id));
  const channels = sortedJoints.flatMap((j) =>
    bakeJointChannels(j, frames, schedule, ikLocked.has(j.id)),
  );

  const baked = deepFreeze({
    id: clip.id,
    name: clip.name,
    ...(clip.purpose && { purpose: clip.purpose }),
    duration: clip.duration,
    fps: clip.fps,
    loop: clip.loop,
    loopMode: clip.loopMode ?? clip.loop,
    channels,
    cues: normalizeMotionCues(clip.cues ?? [], evaluator.gaitCues),
    ...(travel && { travel }),
    sampledFrames: frames.length,
  });
  return { baked, footLockSpecs };
};

/**
 * Full 120Hz deterministic Animation pipeline:
 * Layer Stack -> Multi-limb IK & Foot-Lock -> RK4 Secondary Physics -> Combat Ops -> Quat RDP Bake + Cues.
 */
export const bakeClip = (clip: ClipSpec): BakedClip => bakeClipWithFootLockSpecs(clip).baked;
