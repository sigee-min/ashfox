import type { BakedClip, FootLockWindow, Quat, RigJoint } from '../../animation/contract';
import { EPS, activeFootLockWindow, classifyFootLockWindows } from '../../animation/footLock';
import { prepareBakedChannels } from '../../animation/numericChannel';
import { quatAngleDeg, rotateVec3ByQuat } from '../../animation/quat';
import { computeWorldTransforms, buildRigJointIndex } from '../../animation/rigIndex';
import type { WorldPose } from '../../animation/worldPose';
import { createLazyValue } from '../../lazy';
import {
  checkDeathGroundContact,
  motionBones,
  findMatchingAnimClip,
  minSkinY,
  prepareBakedWorldSampler,
  type MotionGateContext,
  type MotionClipPoses,
} from './motionDeathGate';
import {
  buildChannelLookup,
  poseBonesAt,
  prepareBonePoseSampler,
  transformObb,
  type PosedTransform,
} from './poseObb';
import { checksAim, MAX_STANCE_TIP_BACKWARD_Z } from './weaponGripAxis';

/** Max per-frame rotation delta on non-`step` tracks (degrees). */
const MAX_FRAME_JUMP_DEG = 35;
/** Max angular velocity on non-`step` tracks (deg/s). */
const MAX_ANGULAR_VEL_DEG_S = 1800;
/** Stance foot ground contact bounds: [-0.02m, +0.025m] = [-0.32u, +0.40u]. */
const MIN_FOOT_Y_U = -0.32;
const MAX_FOOT_Y_U = 0.4;
/** Max planted foot drift & penetration on serialized IK lock windows (units). */
const MAX_LOCK_DRIFT_U = 0.0005;
const MAX_LOCK_PENETRATION_U = 0.0005;

export interface FootLockGateSpec {
  readonly limbId: string;
  readonly side: string;
  readonly endEffectorId: string;
  readonly groundY: number;
  readonly soleOffsetY: number;
  readonly windows: readonly FootLockWindow[];
  readonly groundVelocity?: readonly [number, number, number];
}

const sampleMinAcrossSteps = (duration: number, sampleY: (time: number) => number): number => {
  let minY = Infinity;
  for (let s = 0; s <= 32; s += 1) {
    const y = sampleY((s / 32) * duration);
    if (y < minY) minY = y;
  }
  return minY;
};

const checkRotationContinuity = (clip: BakedClip, failures: string[]): void => {
  const frameDt = 1 / Math.max(1, clip.fps);
  for (const ch of clip.channels) {
    if (ch.property !== 'rotation' || ch.keys.length < 2) continue;
    let maxFrameDeg = 0;
    let maxVel = 0;
    for (let i = 1; i < ch.keys.length; i += 1) {
      const a = ch.keys[i - 1]!;
      const b = ch.keys[i]!;
      const dt = b.time - a.time;
      if (a.interpolation === 'step' || dt <= EPS) continue;
      const deg = quatAngleDeg(a.value as Quat, b.value as Quat);
      const vel = deg / dt;
      const stepDeg = dt <= frameDt + 1e-4 ? deg : vel * frameDt;
      if (stepDeg > maxFrameDeg) maxFrameDeg = stepDeg;
      if (vel > maxVel) maxVel = vel;
    }
    if (maxFrameDeg > MAX_FRAME_JUMP_DEG || maxVel > MAX_ANGULAR_VEL_DEG_S) {
      failures.push(
        `rotation_continuity(${clip.name}.${ch.jointId}): jump=${maxFrameDeg.toFixed(1)}deg, vel=${maxVel.toFixed(0)}deg/s`,
      );
    }
  }
};

const checkFootGroundContact = (
  feet: ReadonlySet<string>,
  clip: BakedClip,
  ctx: MotionGateContext,
  restWorld: ReadonlyMap<string, PosedTransform> | null,
  failures: string[],
  poses: MotionClipPoses,
): void => {
  let minFootY = Infinity;
  if (ctx.obbs && restWorld && poses.source) {
    const footObbs = ctx.obbs.filter((o) => o.parentId && feet.has(o.parentId));
    const src = poses.source;
    minFootY = sampleMinAcrossSteps(src.duration, (t) => {
      const posed = src.sample(t);
      let minY = Infinity;
      for (const obb of footObbs) {
        const y = transformObb(obb, restWorld, posed).aabbMin[1];
        if (y < minY) minY = y;
      }
      return minY;
    });
  } else if (ctx.skinBounds && poses.baked) {
    const footBounds = ctx.skinBounds.filter((b) => feet.has(b.boneId));
    const bk = poses.baked;
    if (footBounds.length > 0) {
      minFootY = sampleMinAcrossSteps(clip.duration, (t) => minSkinY(footBounds, bk(t)));
    }
  }
  if (Number.isFinite(minFootY) && (minFootY < MIN_FOOT_Y_U || minFootY > MAX_FOOT_Y_U)) {
    failures.push(
      `foot_ground_contact(${clip.name}): minFootY=${minFootY.toFixed(2)}u outside [${MIN_FOOT_Y_U}, ${MAX_FOOT_Y_U}]u`,
    );
  }
};

const checkWeaponStanceAimForward = (
  clip: BakedClip,
  held: string | undefined,
  failures: string[],
  poses: MotionClipPoses,
): void => {
  if (!held || !checksAim(clip.purpose)) return;
  const ids = [held];
  let worstZ = -Infinity;
  let worstT = 0;
  for (let s = 0; s <= 16; s += 1) {
    const t = (s / 16) * clip.duration;
    const pose = poses.source?.sample(t).get(held) ?? poses.baked?.(t, ids).get(held);
    if (!pose) continue;
    const dz = rotateVec3ByQuat([0, 0, -1], pose.quat)[2];
    if (dz > worstZ) {
      worstZ = dz;
      worstT = t;
    }
  }
  if (worstZ > MAX_STANCE_TIP_BACKWARD_Z + 1e-4) {
    failures.push(
      `weapon_forward_direction(${clip.name}@${worstT.toFixed(2)}s): dir.z=${worstZ.toFixed(2)} (> +${MAX_STANCE_TIP_BACKWARD_Z.toFixed(2)})`,
    );
  }
};

const collectLockSampleTimes = (clip: BakedClip): readonly number[] => {
  const times = new Set<number>([0, clip.duration]);
  for (let s = 0; s <= 64; s += 1) {
    times.add((s / 64) * clip.duration);
  }
  for (const ch of clip.channels) {
    for (let i = 0; i < ch.keys.length; i += 1) {
      const t = ch.keys[i]!.time;
      times.add(t);
      if (i + 1 < ch.keys.length) {
        times.add(0.5 * (t + ch.keys[i + 1]!.time));
      }
    }
  }
  return [...times].sort((a, b) => a - b);
};

const checkSingleFootLockSpec = (
  clip: BakedClip,
  spec: FootLockGateSpec,
  times: readonly number[],
  sampleWorld: ReturnType<typeof prepareBakedWorldSampler>,
  restWorld: ReadonlyMap<string, WorldPose>,
  loop: boolean,
  failures: string[],
): void => {
  if (spec.windows.length === 0) return;
  const meta = classifyFootLockWindows(spec.windows, loop);
  const vel = spec.groundVelocity ?? ([0, 0, 0] as const);
  const anchors = new Map<number, readonly [number, number, number]>();
  const expectedY = spec.groundY + spec.soleOffsetY;
  let worstDrift = 0;
  let worstDriftT = 0;
  let worstPen = 0;
  let worstPenT = 0;
  for (const t of times) {
    const phase = t / clip.duration;
    const hit = activeFootLockWindow(phase, spec.windows, meta);
    if (hit.group < 0) continue;
    const endPos = sampleWorld(t, [spec.endEffectorId]).get(spec.endEffectorId)?.pos;
    if (!endPos) continue;
    const travelT = (hit.cycleOffset + phase) * clip.duration;
    const groundX = endPos[0] + vel[0] * travelT;
    const groundZ = endPos[2] + vel[2] * travelT;
    let anchor = anchors.get(hit.group);
    if (!anchor) {
      anchor = [groundX, expectedY, groundZ];
      anchors.set(hit.group, anchor);
    }
    const drift = Math.hypot(groundX - anchor[0], endPos[1] - anchor[1], groundZ - anchor[2]);
    if (drift > worstDrift) [worstDrift, worstDriftT] = [drift, t];
    const pen = expectedY - endPos[1];
    if (pen > worstPen) [worstPen, worstPenT] = [pen, t];
  }
  if (worstDrift > MAX_LOCK_DRIFT_U) {
    failures.push(
      `foot_lock_drift(${clip.name}, ${spec.side}, limb=${spec.limbId}, sample=${worstDriftT.toFixed(4)}s): residual=${worstDrift.toFixed(5)}u (> ${MAX_LOCK_DRIFT_U}u)`,
    );
  }
  if (worstPen > MAX_LOCK_PENETRATION_U) {
    const restY = restWorld.get(spec.endEffectorId)?.pos[1] ?? expectedY;
    failures.push(
      `foot_lock_penetration(${clip.name}, ${spec.side}, limb=${spec.limbId}, sample=${worstPenT.toFixed(4)}s): residual=${worstPen.toFixed(5)}u (expectedY=${expectedY.toFixed(4)}u, restY=${restY.toFixed(4)}u)`,
    );
  }
};

/**
 * Re-verify planted sole drift and penetration on final decimated/retargeted transforms
 * at keys, between keys and across the loop seam.
 */
export const evaluateFootLockGates = (
  clip: BakedClip,
  joints: readonly RigJoint[],
  specs: readonly FootLockGateSpec[],
  samplers = prepareBakedChannels(clip.channels),
): readonly string[] => {
  if (specs.length === 0 || clip.duration <= EPS) return [];
  const failures: string[] = [];
  const sampleWorld = prepareBakedWorldSampler(joints, clip.channels, samplers);
  const times = collectLockSampleTimes(clip);
  const loop = clip.loop === 'loop';
  const restWorld: Map<string, WorldPose> = computeWorldTransforms(
    buildRigJointIndex(joints),
    Object.fromEntries(
      joints.map((j) => [
        j.id,
        { position: j.restPosition, rotation: j.restRotation, scale: j.restScale },
      ]),
    ),
  );
  for (const spec of specs) {
    checkSingleFootLockSpec(clip, spec, times, sampleWorld, restWorld, loop, failures);
  }
  return failures;
};

/** Evaluate hard motion physics and biomechanical gates across all clips. */
export const evaluateHardMotionGates = (
  ctx: MotionGateContext,
  samplers = prepareBakedChannels(ctx.clips.flatMap((clip) => clip.channels)),
): readonly string[] => {
  const failures: string[] = [];
  const restWorld =
    ctx.restWorld ?? (ctx.model ? poseBonesAt(ctx.model.scene.nodes, new Map(), 0) : null);
  const bones = motionBones(ctx);
  const hasLocomotionFeet = bones.some(
    (b) => b.locomotion === 'quadruped' || b.locomotion === 'biped',
  );
  const feet = new Set<string>(
    bones.filter((b) => b.limb === 'leg' && b.role === 'end_limb').map((b) => b.id),
  );
  const held = bones.find((b) => b.role === 'prop' && b.attachment === 'held')?.id;
  for (const clip of ctx.clips) {
    const animClip = ctx.model && findMatchingAnimClip(ctx.model, clip);
    const source =
      ctx.model && animClip
        ? createLazyValue(() =>
            prepareBonePoseSampler(ctx.model!.scene.nodes, buildChannelLookup(animClip)),
          )
        : null;
    const baked = ctx.joints
      ? createLazyValue(() => prepareBakedWorldSampler(ctx.joints!, clip.channels, samplers))
      : null;
    const poses: MotionClipPoses = {
      source:
        source && animClip
          ? { duration: animClip.durationSeconds, sample: (t) => source()(t) }
          : null,
      baked: baked ? (t, ids) => baked()(t, ids) : null,
    };
    checkRotationContinuity(clip, failures);
    checkDeathGroundContact(clip, ctx, restWorld, failures, poses, samplers);
    checkWeaponStanceAimForward(clip, held, failures, poses);
    if (
      hasLocomotionFeet &&
      feet.size > 0 &&
      (clip.purpose === 'symmetric_stride' || clip.purpose === 'stride')
    ) {
      checkFootGroundContact(feet, clip, ctx, restWorld, failures, poses);
    }
  }
  return failures;
};
