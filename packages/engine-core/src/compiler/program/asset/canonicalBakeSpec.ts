import { gaitFootLimbId } from '../../../animation/gait';
import { normalizeQuat, quatFromEulerXyzDeg } from '../../../animation/quat';
import type {
  JointRole,
  JointTrack,
  PoseKeyframe,
  Quat,
  RigJoint,
  RigSpec,
  TransformKeyframe as BakeKey,
  WaveTrackBinding,
} from '../../../animation/contract';
import type { Vec3 } from '../../../model/identity';
import type { BoneNode } from '../../../model/scene';
import type { AssetDiagnostic } from '../../../project/program/asset/contract';
import { canonicalNumber, NUMBER_BOUNDARY, type Location } from './canonicalSupport';
import type {
  InstantiatedAssetIr,
  InstantiatedMotion,
  InstantiatedMotionChannel,
  InstantiatedPoseKey,
  InstantiatedWaveBinding,
} from './ir';

const RAD_TO_DEG = 180 / Math.PI;
const VALID_ROLES = new Set<JointRole>([
  'root',
  'pelvis',
  'body',
  'head',
  'arm',
  'leg',
  'wing',
  'tail',
  'cloth',
  'weapon',
  'prop',
]);

/** Converts a quaternion to intrinsic XYZ Euler degrees for animation channel lowering. */
export const quatToEulerDeg = (q: Quat): readonly [number, number, number] => {
  const [x, y, z, w] = normalizeQuat(q);
  const sinY = Math.max(-1, Math.min(1, 2 * (w * y + x * z)));
  const ry = Math.asin(sinY);
  let rx = 0;
  let rz = 0;
  if (Math.abs(sinY) < 0.99999) {
    rx = Math.atan2(2 * (w * x - y * z), 1 - 2 * (x * x + y * y));
    rz = Math.atan2(2 * (w * z - x * y), 1 - 2 * (y * y + z * z));
  } else {
    rx = Math.atan2(2 * (w * x + y * z), 1 - 2 * (x * x + z * z));
  }
  const clean = (v: number): number => {
    const deg = v * RAD_TO_DEG;
    return Math.abs(deg) < 1e-6 ? 0 : Number(deg.toFixed(4));
  };
  return [clean(rx), clean(ry), clean(rz)];
};

export const toVec3 = (
  val: InstantiatedMotionChannel['keys'][number]['value'],
  unit: 'unit' | 'degree' | 'ratio',
  loc: Location,
  diagnostics: AssetDiagnostic[],
): Vec3 => {
  const nums = val.values.map(
    (c) => canonicalNumber(c, unit, NUMBER_BOUNDARY, loc, diagnostics) ?? 0,
  );
  return [nums[0]!, nums[1]!, nums[2]!];
};

export const toTracks = (
  channels: readonly InstantiatedMotionChannel[],
  loc: Location,
  diagnostics: AssetDiagnostic[],
): JointTrack[] =>
  channels.map((ch) => {
    const unit =
      ch.property === 'position' ? 'unit' : ch.property === 'rotation' ? 'degree' : 'ratio';
    const keys: BakeKey[] = ch.keys.map((k) => ({
      time: canonicalNumber(k.time, 'second', NUMBER_BOUNDARY, loc, diagnostics) ?? 0,
      value: toVec3(k.value, unit, loc, diagnostics),
      curve: k.curve ?? {
        kind:
          k.interpolation === 'step'
            ? 'step'
            : k.interpolation === 'catmullrom'
              ? 'smooth'
              : 'linear',
      },
    }));
    return { jointId: ch.targetBoneId, property: ch.property, keys };
  });

export const toWaves = (waves: readonly InstantiatedWaveBinding[]): WaveTrackBinding[] =>
  waves.map((w) => ({
    jointId: w.targetBoneId,
    property: w.property,
    axis: w.axis,
    spec: w.spec,
    scale: w.scale,
  }));

export const toPoseKeys = (
  poseKeys: readonly InstantiatedPoseKey[],
  loc: Location,
  diagnostics: AssetDiagnostic[],
): PoseKeyframe[] =>
  poseKeys.map((pk) => ({
    time: canonicalNumber(pk.time, 'second', NUMBER_BOUNDARY, loc, diagnostics) ?? 0,
    poseId: pk.poseId,
    curve: pk.curve,
  }));

const buildJointSpec = (
  bone: InstantiatedAssetIr['bones'][number],
  nodeById: Map<string, BoneNode>,
  semanticToId: ReadonlyMap<string, string>,
): RigJoint => {
  const nodeId = semanticToId.get(bone.semanticJoint);
  const node = nodeId ? nodeById.get(nodeId) : undefined;
  const parentNode = node?.parentId ? nodeById.get(node.parentId) : undefined;
  const p = node?.transform.pivot ?? [0, 0, 0];
  const pp = parentNode?.transform.pivot ?? [0, 0, 0];
  const role: JointRole =
    bone.role && VALID_ROLES.has(bone.role as JointRole) ? (bone.role as JointRole) : 'body';
  return {
    id: bone.semanticJoint,
    parentId: bone.parentId,
    role,
    channels: bone.channels && bone.channels.length > 0 ? bone.channels : ['rotation', 'scale'],
    restPosition: [p[0] - pp[0], p[1] - pp[1], p[2] - pp[2]],
    restRotation: quatFromEulerXyzDeg(node?.transform.rotation ?? [0, 0, 0]),
    restScale: node?.transform.scale ?? [1, 1, 1],
    ...(bone.mirror ? { mirror: bone.mirror } : {}),
    ...(bone.limits ? { limits: bone.limits } : {}),
  };
};

/** Candidate geometry only; the prepared layer stack decides which gait constraints are active. */
const candidateLimbs = (motion: InstantiatedMotion): ReadonlySet<string> => {
  const ids = new Set((motion.iks ?? []).map((ik) => ik.limb));
  for (const layer of motion.layers ?? []) {
    if (!layer.gait) continue;
    for (const side of ['foot_l', 'foot_r'] as const) {
      const id = gaitFootLimbId(layer.gait, side);
      if (id !== null) ids.add(id);
    }
  }
  return ids;
};

const buildIkLimbSpec = (
  ik: NonNullable<InstantiatedAssetIr['ikLimbs']>[string],
  footLocks: readonly { readonly start: number; readonly end: number }[] | undefined,
) => ({
  id: ik.id,
  chain: ik.chain,
  ...(ik.endEffector ? { endEffectorId: ik.endEffector } : {}),
  pole: ik.pole,
  ...(ik.ground !== null ? { ground: ik.ground } : {}),
  ...(ik.mirror ? { mirror: ik.mirror } : {}),
  // An explicit `ik` block without windows still enables ground correction independently of gait.
  ...(footLocks !== undefined ? { footLockWindows: footLocks } : {}),
});

/** Lowers instantiated IR bones, chains, and opted-in IK limbs into a bake-ready RigSpec. */
export const buildRigSpec = (
  ir: InstantiatedAssetIr,
  bones: readonly BoneNode[],
  semanticToId: ReadonlyMap<string, string>,
  motion: InstantiatedMotion,
  duration: number,
): RigSpec => {
  const nodeById = new Map(bones.map((b) => [b.id as string, b]));
  // Authored foot_lock windows are seconds; the IK solver compares normalized clip phase.
  const toPhase = (seconds: number): number => (duration > 0 ? seconds / duration : 0);
  const footLockMap = new Map(
    (motion.iks ?? []).map((ik) => [
      ik.limb,
      ik.footLocks.map((w) => ({ start: toPhase(w.start), end: toPhase(w.end) })),
    ]),
  );
  const candidates = candidateLimbs(motion);
  return {
    joints: ir.bones.map((bone) => buildJointSpec(bone, nodeById, semanticToId)),
    chains: Object.values(ir.chains ?? {}).map((c) => ({ id: c.id, joints: c.joints })),
    ikLimbs: Object.values(ir.ikLimbs ?? {})
      .filter((ik) => candidates.has(ik.id))
      .map((ik) => buildIkLimbSpec(ik, footLockMap.get(ik.id))),
  };
};
