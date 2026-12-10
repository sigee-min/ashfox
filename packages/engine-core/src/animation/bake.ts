import { compareText } from '@ashfox/internal-contracts';
import { deepFreeze } from '../immutable';
import { add3, cleanVec3, cleanZero, length3, mul3, sub3 } from '../math/vec3';
import type {
  BakedChannel,
  BakedClip,
  BakedKey,
  ClipSpec,
  CueEvent,
  Quat,
  RigJoint,
  SecondarySpec,
} from './contract';
import type { Vec3 } from '../model/identity';
import { collectCombatStepBoundaries, evaluateCombatForJoint, evaluateHitstop } from './combat';
import { applyIkLimbPass } from './ik';
import {
  evaluateLayerStack,
  prepareLayerEvaluator,
  resolveLimbConstraints,
  type EvaluatedJointTransform,
} from './layers';
import { IDENTITY_QUAT, mulQuat, quatAngleDeg, slerpQuat } from './quat';
import { buildRigJointIndex, computeWorldTransforms, type RigJointIndex } from './rigIndex';
import { SPRING_SUBSTEP_HZ, solveSecondaryChain, type SecondaryJointInput } from './spring';

const DEFAULT_ANGLE_TOL_DEG = 0.15;
const DEFAULT_POS_TOL = 0.002;
const EPS = 1e-6;

const BAKE_CLEAN = { epsilon: 1e-6, decimals: 6 } as const;
const cleanQuat = (q: Quat): Quat => [
  cleanZero(q[0], BAKE_CLEAN),
  cleanZero(q[1], BAKE_CLEAN),
  cleanZero(q[2], BAKE_CLEAN),
  cleanZero(q[3], BAKE_CLEAN),
];

const lerpVec3 = (a: Vec3, b: Vec3, u: number): Vec3 => [
  a[0] + (b[0] - a[0]) * u,
  a[1] + (b[1] - a[1]) * u,
  a[2] + (b[2] - a[2]) * u,
];

interface SampledFrame {
  readonly time: number;
  readonly pose: Record<string, EvaluatedJointTransform>;
}

const applySecondaryPass = (
  frames: SampledFrame[],
  clip: ClipSpec,
  spec: SecondarySpec,
  rigIndex: RigJointIndex,
): void => {
  const chainJointIds =
    spec.targetKind === 'chain'
      ? (clip.rig.chains?.find((c) => c.id === spec.targetId)?.joints ?? [])
      : [spec.targetId];
  const joints = chainJointIds
    .map((id) => rigIndex.byId.get(id))
    .filter((j): j is RigJoint => j !== undefined);
  if (joints.length === 0) return;

  const rootJoint = joints[0]!;
  const parentSamples = frames.map((frame) => {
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
    targetLocalQuats: frames.map((f) => f.pose[joint.id]?.rotation ?? joint.restRotation),
  }));

  const solvedChannels = solveSecondaryChain({
    spec,
    joints: jointInputs,
    parentSamples,
    duration: clip.duration,
    loop: clip.loop === 'loop',
  });

  for (const ch of solvedChannels) {
    for (let i = 0; i < frames.length; i += 1) {
      const k = ch.keys[Math.min(ch.keys.length - 1, i)];
      if (!k) continue;
      const q = k.value as Quat;
      frames[i]!.pose[ch.jointId] = {
        ...frames[i]!.pose[ch.jointId]!,
        rotation: q,
      };
    }
  }
};

const nearestMarkIndex = (
  times: readonly number[],
  mark: number,
): { idx: number; dist: number } => {
  let idx = -1;
  let dist = Infinity;
  for (let i = 0; i < times.length; i += 1) {
    const d = Math.abs(times[i]! - mark);
    if (d < dist) {
      dist = d;
      idx = i;
    }
  }
  return { idx, dist };
};

const splitSpanIndices = (
  times: readonly number[],
  stepMarks: readonly number[],
): {
  readonly splits: readonly number[];
  readonly stepIdxSet: ReadonlySet<number>;
} => {
  const indices = new Set<number>([0, times.length - 1]);
  const stepIdxSet = new Set<number>();
  for (const mark of stepMarks) {
    const { idx: best, dist: bestDist } = nearestMarkIndex(times, mark);
    if (best < 0 || bestDist > 0.015) continue;
    if (best > 0) {
      indices.add(best - 1);
      stepIdxSet.add(times[best]! > mark + EPS ? best - 1 : best);
    } else {
      stepIdxSet.add(best);
    }
    indices.add(best);
  }
  return { splits: [...indices].sort((a, b) => a - b), stepIdxSet };
};

const rdpCollect = <T>(
  items: readonly { readonly time: number; readonly val: T }[],
  lo: number,
  hi: number,
  tol: number,
  errorFn: (a: T, b: T, u: number, actual: T) => number,
  out: Set<number>,
): void => {
  if (hi - lo <= 1) return;
  const start = items[lo]!;
  const end = items[hi]!;
  const span = Math.max(EPS, end.time - start.time);
  let maxErr = -1;
  let maxIdx = -1;
  for (let i = lo + 1; i < hi; i += 1) {
    const curr = items[i]!;
    const u = (curr.time - start.time) / span;
    const err = Number(errorFn(start.val, end.val, u, curr.val).toFixed(6));
    if (err > maxErr) {
      maxErr = err;
      maxIdx = i;
    }
  }
  if (maxErr > tol && maxIdx > lo && maxIdx < hi) {
    out.add(maxIdx);
    rdpCollect(items, lo, maxIdx, tol, errorFn, out);
    rdpCollect(items, maxIdx, hi, tol, errorFn, out);
  }
};

const splitLargeQuatSpan = (
  samples: readonly { readonly time: number; readonly val: Quat }[],
  lo: number,
  hi: number,
  keep: Set<number>,
): void => {
  if (hi - lo <= 1) return;
  if (quatAngleDeg(samples[lo]!.val, samples[hi]!.val) <= 60) return;
  const mid = Math.floor((lo + hi) / 2);
  keep.add(mid);
  splitLargeQuatSpan(samples, lo, mid, keep);
  splitLargeQuatSpan(samples, mid, hi, keep);
};

const splitLargeQuatChords = (
  samples: readonly { readonly time: number; readonly val: Quat }[],
  keep: Set<number>,
): void => {
  const ordered = [...keep].sort((a, b) => a - b);
  for (let i = 0; i < ordered.length - 1; i += 1) {
    splitLargeQuatSpan(samples, ordered[i]!, ordered[i + 1]!, keep);
  }
};

const decimateSamples = <T extends Vec3 | Quat>(
  samples: readonly { readonly time: number; readonly val: T }[],
  stepBoundaries: readonly number[],
  tolerance: number,
  errorFn: (a: T, b: T, u: number, actual: T) => number,
  cleanFn: (val: T) => T,
  postSplitFn?: (
    items: readonly { readonly time: number; readonly val: T }[],
    keep: Set<number>,
  ) => void,
): readonly BakedKey[] => {
  if (samples.length === 0) return [];
  if (samples.length === 1) {
    return [
      {
        time: cleanZero(samples[0]!.time, BAKE_CLEAN),
        value: cleanFn(samples[0]!.val),
        interpolation: 'linear',
      },
    ];
  }
  const { splits, stepIdxSet } = splitSpanIndices(
    samples.map((s) => s.time),
    stepBoundaries,
  );
  const keep = new Set<number>(splits);
  for (let s = 0; s < splits.length - 1; s += 1) {
    rdpCollect(samples, splits[s]!, splits[s + 1]!, tolerance, errorFn, keep);
  }
  postSplitFn?.(samples, keep);
  return [...keep]
    .sort((a, b) => a - b)
    .map((idx) => {
      const sample = samples[idx]!;
      return {
        time: cleanZero(sample.time, BAKE_CLEAN),
        value: cleanFn(sample.val),
        interpolation: stepIdxSet.has(idx) ? 'step' : 'linear',
      };
    });
};

/** Quaternion-aware Ramer-Douglas-Peucker decimation preserving STEP boundaries. */
export const decimateQuatSamples = (
  samples: readonly { readonly time: number; readonly val: Quat }[],
  stepBoundaries: readonly number[],
): readonly BakedKey[] =>
  decimateSamples(
    samples,
    stepBoundaries,
    DEFAULT_ANGLE_TOL_DEG,
    (a, b, u, actual) => quatAngleDeg(actual, slerpQuat(a, b, u)),
    cleanQuat,
    splitLargeQuatChords,
  );

/** Vec3 Ramer-Douglas-Peucker decimation preserving STEP boundaries. */
export const decimateVec3Samples = (
  samples: readonly { readonly time: number; readonly val: Vec3 }[],
  stepBoundaries: readonly number[],
): readonly BakedKey[] =>
  decimateSamples(
    samples,
    stepBoundaries,
    DEFAULT_POS_TOL,
    (a, b, u, actual) => length3(sub3(actual, lerpVec3(a, b, u))),
    (v) => cleanVec3(v, BAKE_CLEAN),
  );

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
  totalSteps: number,
): SampledFrame[] => {
  const frames: SampledFrame[] = [];
  for (let i = 0; i <= totalSteps; i += 1) {
    const t = Number(((i / totalSteps) * clip.duration).toFixed(6));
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
  stepMarks: readonly number[],
): BakedChannel[] => {
  const channels: BakedChannel[] = [];
  if (joint.channels.includes('position')) {
    channels.push({
      jointId: joint.id,
      property: 'position',
      keys: decimateVec3Samples(
        frames.map((f) => ({ time: f.time, val: f.pose[joint.id]!.position })),
        stepMarks,
      ),
    });
  }
  if (joint.channels.includes('rotation')) {
    channels.push({
      jointId: joint.id,
      property: 'rotation',
      keys: decimateQuatSamples(
        frames.map((f) => ({ time: f.time, val: f.pose[joint.id]!.rotation })),
        stepMarks,
      ),
    });
  }
  if (joint.channels.includes('scale')) {
    channels.push({
      jointId: joint.id,
      property: 'scale',
      keys: decimateVec3Samples(
        frames.map((f) => ({ time: f.time, val: f.pose[joint.id]!.scale })),
        stepMarks,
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
  const evaluator = prepareLayerEvaluator(clip);
  const frames = sampleBaseFrames(clip, evaluator, totalSteps);

  const rigIndex = buildRigJointIndex(clip.rig.joints);
  for (const limb of clip.rig.ikLimbs ?? []) {
    applyIkLimbPass(frames, clip, limb, resolveLimbConstraints(evaluator, limb), rigIndex);
  }
  for (const sec of clip.secondaries ?? []) {
    applySecondaryPass(frames, clip, sec, rigIndex);
  }
  applyCombatPass(frames, clip);

  const stepMarks = collectCombatStepBoundaries(clip.combat);
  const sortedJoints = [...clip.rig.joints].sort((a, b) => compareText(a.id, b.id));
  const channels = sortedJoints.flatMap((j) => bakeJointChannels(j, frames, stepMarks));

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
