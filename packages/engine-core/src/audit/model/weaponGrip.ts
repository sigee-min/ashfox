import { compareText, round2 } from '@ashfox/internal-contracts';
import { rotateVec3ByQuat } from '../../animation/quat';
import { poseBonesAt, type WorldPose } from '../../animation/worldPose';
import { dot3 } from '../../math/vec3';
import type { CompiledModel } from '../../model/compiled';
import type { Vec3 } from '../../model/identity';
import type { BoneNode, SceneNode } from '../../model/scene';
import type { AssetAuthoringTelemetry } from '../../model/telemetry';
import {
  boneIsOrDescendsFrom,
  boneOwnedByAny,
  closestPointOnObb,
  nearestObb,
} from './solidDistance';
import type { AuditGateResult } from '../contract';
import type { AuditObb, AuditSceneGeometry } from './geometry';
import {
  findFirstPoseClearanceViolation,
  inverseObbOriginDelta,
  inversePoseDelta,
} from './poseObb';
import {
  checkStandaloneWeaponAxis,
  checkWeaponForwardInStanceClips,
  findWeaponAimBoneId,
  isPrimaryAxisMainHandWeapon,
  type GripIssue,
  type HandheldSocket,
} from './weaponGripAxis';

const collectHandheldSockets = (
  nodes: Readonly<Record<string, SceneNode>>,
  rawTelemetry?: AssetAuthoringTelemetry,
): readonly HandheldSocket[] => {
  const sockets: HandheldSocket[] = [];
  for (const socket of rawTelemetry?.sockets ?? []) {
    const bone = nodes[socket.boneId];
    if (bone?.kind === 'bone' && socket.role === 'grip')
      sockets.push({ bone, fromPort: socket.fromPort, toPort: socket.toPort });
  }
  return sockets.sort((a, b) => compareText(a.bone.id, b.bone.id));
};

const resolveHandOwnerId = (
  bone: BoneNode,
  nodes: Readonly<Record<string, SceneNode>>,
  solids: readonly AuditObb[],
): string | null => {
  let cur = bone.parentId;
  while (cur !== null) {
    if (solids.some((s) => s.parentId === cur)) return cur;
    const parent = nodes[cur];
    if (!parent || parent.kind !== 'bone') break;
    cur = parent.parentId;
  }
  return null;
};

const deltaTowardObb = (point: Vec3, obb: AuditObb): readonly [number, number, number] => {
  const near = closestPointOnObb(point, obb);
  return [round2(near[0] - point[0]), round2(near[1] - point[1]), round2(near[2] - point[2])];
};

const checkSocketHandTouch = (
  bone: BoneNode,
  socketPos: Vec3,
  nodes: Readonly<Record<string, SceneNode>>,
  solids: readonly AuditObb[],
  restWorld: ReadonlyMap<string, WorldPose>,
): GripIssue | null => {
  const handOwner = resolveHandOwnerId(bone, nodes, solids);
  if (handOwner === null) return null;
  const handHit = nearestObb(
    socketPos,
    solids.filter((s) => s.parentId === handOwner),
  );
  if (!handHit || handHit.dist <= 0.75) return null;
  const delta = inversePoseDelta(
    deltaTowardObb(socketPos, handHit.obb),
    bone.parentId ? restWorld.get(bone.parentId) : undefined,
  );
  return {
    message: `${bone.id}: socket origin is ${handHit.dist.toFixed(2)}u from hand solid "${handOwner}" (max 0.75u).`,
    suggestedFix: {
      target: bone.id,
      field: 'frame.origin',
      delta,
      hint: `Move socket "${bone.id}" frame.origin by (${delta[0]}u, ${delta[1]}u, ${delta[2]}u) toward hand "${handOwner}".`,
    },
  };
};

const checkSocketDorsalAlign = (
  bone: BoneNode,
  restWorld: ReadonlyMap<string, WorldPose>,
): GripIssue | null => {
  const childPose = restWorld.get(bone.id);
  const parentPose = bone.parentId ? restWorld.get(bone.parentId) : undefined;
  if (!childPose || !parentPose) return null;
  const upAlign = dot3(
    rotateVec3ByQuat([0, 1, 0], childPose.quat),
    rotateVec3ByQuat([0, 1, 0], parentPose.quat),
  );
  if (upAlign >= 0.5) return null;
  return {
    message: `${bone.id}: handheld socket dorsal +Y is rolled sideways relative to hand (${upAlign.toFixed(2)} < 0.50).`,
    suggestedFix: {
      target: bone.id,
      field: 'frame.y',
      delta: [0, 1, 0],
      hint: `Align socket "${bone.id}" frame.y with parent hand +Y (currently dot=${upAlign.toFixed(2)} < 0.50).`,
    },
  };
};

const checkHandleAndHandAlignment = (
  socket: HandheldSocket,
  nodes: Readonly<Record<string, SceneNode>>,
  solids: readonly AuditObb[],
  boneParents: ReadonlyMap<string, string | null> | undefined,
  restWorld: ReadonlyMap<string, WorldPose>,
): GripIssue | null => {
  const { bone } = socket;
  const weaponSolids = solids.filter((s) => boneIsOrDescendsFrom(s.parentId, bone.id, boneParents));
  if (weaponSolids.length === 0) return null;
  const socketPos = restWorld.get(bone.id)?.pos ?? bone.transform.pivot;
  const handleSolids = weaponSolids.filter((s) =>
    nodes[s.nodeId]?.tags?.some((tag) => tag === 'grip_contact'),
  );
  const handleHit = nearestObb(socketPos, handleSolids.length > 0 ? handleSolids : weaponSolids)!;
  if (handleHit.dist > 0.35) {
    const worldToward = deltaTowardObb(socketPos, handleHit.obb);
    const ownerPose = restWorld.get(handleHit.obb.parentId ?? bone.id);
    const delta = inverseObbOriginDelta(
      [-worldToward[0], -worldToward[1], -worldToward[2]],
      handleHit.obb,
      ownerPose,
    );
    return {
      message: `${bone.id}: grip origin is ${handleHit.dist.toFixed(2)}u from handle solid (max 0.35u).`,
      suggestedFix: {
        target: handleHit.obb.nodeId,
        field: 'at',
        delta,
        hint: `Shift handle "${handleHit.obb.nodeId}" origin by (${delta[0]}u, ${delta[1]}u, ${delta[2]}u) onto socket "${bone.id}".`,
      },
    };
  }
  return (
    checkSocketHandTouch(bone, socketPos, nodes, solids, restWorld) ??
    checkSocketDorsalAlign(bone, restWorld)
  );
};

const bodyJoint = (n: SceneNode) =>
  n.kind === 'bone' &&
  (n.role === 'hips' ||
    n.role === 'chest' ||
    n.role === 'neck' ||
    n.role === 'head' ||
    n.role === 'spine' ||
    n.role === 'root' ||
    n.limb === 'leg');

const checkWeaponBodyClearance = (
  model: CompiledModel,
  sockets: readonly HandheldSocket[],
  solids: readonly AuditObb[],
  boneParents: ReadonlyMap<string, string | null> | undefined,
  restWorld: ReadonlyMap<string, WorldPose>,
): GripIssue | null => {
  const weaponRootIds = sockets.map((s) => s.bone.id);
  const weaponObbs = solids.filter((s) => boneOwnedByAny(s.parentId, weaponRootIds, boneParents));
  const nodes = Object.values(model.scene.nodes);
  const propIds = nodes.filter((n) => n.kind === 'bone' && n.role === 'prop').map((n) => n.id);
  const core = new Set(
    nodes
      .filter((n) => bodyJoint(n) && !boneOwnedByAny(n.parentId, propIds, boneParents))
      .map((n) => n.id),
  );
  const weapons = new Set(weaponObbs);
  const bodyObbs = solids.filter(
    (s) => s.parentId !== null && core.has(s.parentId) && !weapons.has(s),
  );
  const hit = findFirstPoseClearanceViolation(model, weaponObbs, bodyObbs, restWorld, 0.45, 1.0);
  if (!hit) return null;
  const maxAllowed = hit.label === 'rest' ? 0.45 : 1.0;
  return {
    message: `${hit.moving.nodeId} pierces ${hit.obstacle.nodeId} by ${hit.depth.toFixed(2)}u at ${hit.label} (max ${maxAllowed.toFixed(2)}u).`,
    suggestedFix: {
      target: hit.moving.nodeId,
      field: 'at',
      delta: hit.delta,
      hint: `Shift "${hit.moving.nodeId}" by (${hit.delta[0]}u, ${hit.delta[1]}u, ${hit.delta[2]}u) to clear "${hit.obstacle.nodeId}" at ${hit.label}.`,
    },
  };
};

/** Verify handheld grip/mount socket origins intersect handle solids and clear core body in rest & motion. */
export const evaluateHandheldGripGate = (
  model: CompiledModel,
  scene: AuditSceneGeometry,
  rawTelemetry?: AssetAuthoringTelemetry,
  restWorld: ReadonlyMap<string, WorldPose> = poseBonesAt(model.scene.nodes, new Map(), 0),
): AuditGateResult => {
  const sockets = collectHandheldSockets(model.scene.nodes, rawTelemetry);
  const solids = scene.obbs.filter((o) => !o.isPlane);
  const issues: GripIssue[] = [];
  for (const socket of sockets) {
    const alignIssue = checkHandleAndHandAlignment(
      socket,
      model.scene.nodes,
      solids,
      scene.boneParents,
      restWorld,
    );
    if (alignIssue) issues.push(alignIssue);
  }
  if (sockets.length > 0) {
    const clearanceIssue = checkWeaponBodyClearance(
      model,
      sockets,
      solids,
      scene.boneParents,
      restWorld,
    );
    if (clearanceIssue) issues.push(clearanceIssue);
  }
  const axisIssue = checkStandaloneWeaponAxis(model, sockets, solids, restWorld, rawTelemetry);
  if (axisIssue) issues.push(axisIssue);
  const aimIssue = checkWeaponForwardInStanceClips(model, sockets);
  if (aimIssue) issues.push(aimIssue);
  const weaponBone = findWeaponAimBoneId(model, sockets);
  if (
    sockets.length === 0 &&
    !isPrimaryAxisMainHandWeapon(model, sockets, rawTelemetry) &&
    !weaponBone
  ) {
    return {
      id: 'handheld_grip_alignment',
      passed: true,
      message: 'No handheld weapon/item sockets declared.',
      targets: [],
      fix: '',
    };
  }
  const passed = issues.length === 0;
  return {
    id: 'handheld_grip_alignment',
    passed,
    message: passed
      ? `${Math.max(1, sockets.length)} handheld grip/weapon check(s) align with canonical -Z orientation.`
      : issues[0]!.message,
    targets: issues.slice(0, 6).map((i) => i.message),
    fix: 'Center handheld weapon grip at (0u,0u,0u) with -Z forward and +Y up, align hand socket to palm center, and keep weapon tip forward (dir.z <= +0.20) in stance/cast/aim.',
    ...(passed ? {} : { suggestedFix: issues[0]!.suggestedFix }),
  };
};
