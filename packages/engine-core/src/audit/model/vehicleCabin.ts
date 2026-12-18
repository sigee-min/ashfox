import { compareText, round2 } from '@ashfox/internal-contracts';
import { rotateVec3ByQuat } from '../../animation/quat';
import { worldPointOf } from '../../animation/worldPose';
import { add3 } from '../../math/vec3';
import type { CompiledModel } from '../../model/compiled';
import type { Vec3 } from '../../model/identity';
import type { AssetAuthoringTelemetry } from '../../model/telemetry';
import { pointInsideObb } from './anatomy';
import { boneIsOrDescendsFrom, boneOwnedByAny, closestPointOnObb, nearestObb } from './exprAudit';
import type { AuditGateId, AuditGateResult, AuditSuggestedFix } from '../contract';
import type { AuditObb, AuditSceneGeometry } from './geometry';
import {
  findFirstPoseClearanceViolation,
  inversePoseDelta,
  poseBonesAt,
  type PosedTransform,
} from './poseObb';

interface SeatTarget {
  readonly label: string;
  readonly jointId: string;
  readonly localOffset: Vec3;
  readonly upAxis: Vec3;
}

const SEAT_PROBE_HEIGHTS = [2.5, 4.5, 6.5] as const;
const MAX_DOOR_HINGE_DIST = 0.25;
const MAX_DOOR_CLIP_DEPTH = 0.25;

const skipGate = (id: AuditGateId, message: string, fix: string): AuditGateResult => ({
  id,
  passed: true,
  message,
  targets: [],
  fix,
});

const collectSeatTargets = (rawTelemetry?: AssetAuthoringTelemetry): readonly SeatTarget[] => {
  const out: SeatTarget[] = [];
  for (const a of rawTelemetry?.anchors ?? []) {
    if (a.role === 'seat') {
      out.push({
        label: `anchor:${a.id}`,
        jointId: a.jointId,
        localOffset: a.offset,
        upAxis: [0, 1, 0],
      });
    }
  }
  for (const s of rawTelemetry?.rigSockets ?? []) {
    if (s.contract === 'SeatMount') {
      out.push({
        label: `socket:${s.id}`,
        jointId: s.jointId,
        localOffset: s.origin,
        upAxis: s.upAxis ?? [0, 1, 0],
      });
    }
  }
  return out.sort((a, b) => compareText(a.label, b.label));
};

interface CabinIssue {
  readonly message: string;
  readonly suggestedFix: AuditSuggestedFix;
}

const obbExitDelta = (probe: Vec3, blocker: AuditObb): readonly [number, number, number] => {
  const dx = probe[0] - blocker.center[0];
  const dy = probe[1] - blocker.center[1];
  const dz = probe[2] - blocker.center[2];
  const axes: readonly [Vec3, number][] = [
    [blocker.ax, blocker.half[0]],
    [blocker.ay, blocker.half[1]],
    [blocker.az, blocker.half[2]],
  ];
  let bestVec: readonly [number, number, number] = [0, 1, 0];
  let bestDist = Infinity;
  for (const [axis, half] of axes) {
    const proj = dx * axis[0] + dy * axis[1] + dz * axis[2];
    const pos = Math.max(0.1, half - proj + 0.1);
    const neg = Math.max(0.1, half + proj + 0.1);
    const sign = pos <= neg ? 1 : -1;
    const dist = pos <= neg ? pos : neg;
    if (dist < bestDist) {
      bestDist = dist;
      bestVec = [axis[0] * sign * dist, axis[1] * sign * dist, axis[2] * sign * dist];
    }
  }
  return [round2(bestVec[0]), round2(bestVec[1]), round2(bestVec[2])];
};

const checkSeatClearance = (
  seat: SeatTarget,
  opaqueSolids: readonly AuditObb[],
  restWorld: ReadonlyMap<string, PosedTransform>,
): CabinIssue | null => {
  const pose = restWorld.get(seat.jointId);
  if (!pose) {
    return {
      message: `${seat.label}: owning joint "${seat.jointId}" missing from compiled scene.`,
      suggestedFix: {
        target: seat.label,
        field: 'joint',
        hint: `Bind joint "${seat.jointId}" in the skeleton and component so ${seat.label} exists.`,
      },
    };
  }
  const seatWorld = worldPointOf(pose, seat.localOffset);
  for (const dy of SEAT_PROBE_HEIGHTS) {
    const localUp: Vec3 = [seat.upAxis[0] * dy, seat.upAxis[1] * dy, seat.upAxis[2] * dy];
    const probe = add3(seatWorld, rotateVec3ByQuat(localUp, pose.quat));
    const blocker = opaqueSolids.find((s) => pointInsideObb(probe[0], probe[1], probe[2], s));
    if (blocker) {
      const delta = inversePoseDelta(obbExitDelta(probe, blocker), pose);
      const field = seat.label.startsWith('socket:') ? 'frame.origin' : 'offset';
      return {
        message: `${seat.label}: cabin clearance (+${dy.toFixed(1)}u) is buried inside opaque solid "${blocker.nodeId}".`,
        suggestedFix: {
          target: seat.label,
          field,
          delta,
          hint: `Move ${seat.label} ${field} by (${delta[0]}u, ${delta[1]}u, ${delta[2]}u) or hollow "${blocker.nodeId}".`,
        },
      };
    }
  }
  return null;
};

const collectSeatOccupantRoots = (rawTelemetry?: AssetAuthoringTelemetry): ReadonlySet<string> => {
  const seatSocketIds = new Set(
    (rawTelemetry?.rigSockets ?? []).filter((s) => s.contract === 'SeatMount').map((s) => s.id),
  );
  const roots = new Set<string>();
  for (const conn of rawTelemetry?.sockets ?? []) {
    if (seatSocketIds.has(conn.fromPort)) {
      roots.add(conn.boneId);
    }
  }
  return roots;
};

const evaluateSeatCavityGate = (
  scene: AuditSceneGeometry,
  rawTelemetry: AssetAuthoringTelemetry | undefined,
  restWorld: ReadonlyMap<string, PosedTransform>,
): AuditGateResult => {
  const fix =
    'Replace solid cab blocks with a hollow cabin shell (floor, firewall, pillars, roof) and align seat-role / SeatMount to open seat cushions.';
  const seats = collectSeatTargets(rawTelemetry);
  if (seats.length === 0) {
    return skipGate(
      'seat_cavity_clearance',
      'No seat-role anchors or SeatMount sockets declared.',
      fix,
    );
  }
  const occupantRoots = collectSeatOccupantRoots(rawTelemetry);
  const opaqueSolids = scene.obbs.filter(
    (o) => !o.isPlane && o.opaque && !boneOwnedByAny(o.parentId, occupantRoots, scene.boneParents),
  );
  const issues = seats
    .map((seat) => checkSeatClearance(seat, opaqueSolids, restWorld))
    .filter((issue): issue is CabinIssue => issue !== null);
  const passed = issues.length === 0;
  return {
    id: 'seat_cavity_clearance',
    passed,
    message: passed
      ? `${seats.length} seat anchor/socket volume(s) have open head and chest clearance.`
      : issues[0]!.message,
    targets: issues.slice(0, 6).map((i) => i.message),
    fix,
    ...(passed ? {} : { suggestedFix: issues[0]!.suggestedFix }),
  };
};

const collectDoorBoneIds = (rawTelemetry?: AssetAuthoringTelemetry): readonly string[] =>
  (rawTelemetry?.boneRoles ?? [])
    .filter((b) => b.attachment === 'door')
    .map((b) => b.boneId)
    .sort(compareText);

const checkDoorHingeTouch = (
  doorId: string,
  solids: readonly AuditObb[],
  boneParents: ReadonlyMap<string, string | null> | undefined,
  restWorld: ReadonlyMap<string, PosedTransform>,
): CabinIssue | null => {
  const owned = solids.filter((s) => boneIsOrDescendsFrom(s.parentId, doorId, boneParents));
  if (owned.length === 0) {
    return {
      message: `${doorId}: door joint has no solid geometry.`,
      suggestedFix: {
        target: doorId,
        field: 'geometry',
        hint: `Add solid door panel geometry under bone "${doorId}".`,
      },
    };
  }
  const hinge = restWorld.get(doorId)?.pos ?? [0, 0, 0];
  const { obb: closest, dist: minDist } = nearestObb(hinge, owned)!;
  if (minDist > MAX_DOOR_HINGE_DIST) {
    const near = closestPointOnObb(hinge, closest);
    const delta = inversePoseDelta(
      [near[0] - hinge[0], near[1] - hinge[1], near[2] - hinge[2]],
      restWorld.get(doorId),
    );
    return {
      message: `${doorId}: door geometry is ${minDist.toFixed(2)}u from hinge pivot (max ${MAX_DOOR_HINGE_DIST.toFixed(2)}u).`,
      suggestedFix: {
        target: doorId,
        field: 'parent_origin',
        delta,
        hint: `Shift "${doorId}" parent_origin by (${delta[0]}u, ${delta[1]}u, ${delta[2]}u) to sit flush on "${closest.nodeId}".`,
      },
    };
  }
  return null;
};

const evaluateDoorHingeGate = (
  model: CompiledModel,
  scene: AuditSceneGeometry,
  rawTelemetry: AssetAuthoringTelemetry | undefined,
  restWorld: ReadonlyMap<string, PosedTransform>,
): AuditGateResult => {
  const fix =
    'Align role = door parent_origin to the front A-pillar outer corner, touch door geometry to its hinge pivot, and clear cab walls/pillars through full swing.';
  const doorIds = collectDoorBoneIds(rawTelemetry);
  if (doorIds.length === 0) {
    return skipGate('door_hinge_flush', 'No role = door joints declared.', fix);
  }
  const solids = scene.obbs.filter((o) => !o.isPlane);
  const doorSet = new Set(doorIds);
  const issues = doorIds
    .map((id) => checkDoorHingeTouch(id, solids, scene.boneParents, restWorld))
    .filter((issue): issue is CabinIssue => issue !== null);
  const doorSolids = solids.filter((s) => boneOwnedByAny(s.parentId, doorSet, scene.boneParents));
  const cabSolids = solids.filter(
    (s) => s.opaque && !boneOwnedByAny(s.parentId, doorSet, scene.boneParents),
  );
  const hit = findFirstPoseClearanceViolation(
    model,
    doorSolids,
    cabSolids,
    restWorld,
    MAX_DOOR_CLIP_DEPTH,
    MAX_DOOR_CLIP_DEPTH,
  );
  if (hit) {
    issues.push({
      message: `${hit.moving.nodeId} clips ${hit.obstacle.nodeId} by ${hit.depth.toFixed(2)}u at ${hit.label} (max ${MAX_DOOR_CLIP_DEPTH.toFixed(2)}u).`,
      suggestedFix: {
        target: hit.moving.nodeId,
        field: 'at',
        delta: hit.delta,
        hint: `Shift "${hit.moving.nodeId}" or hinge by (${hit.delta[0]}u, ${hit.delta[1]}u, ${hit.delta[2]}u) to clear "${hit.obstacle.nodeId}" at ${hit.label}.`,
      },
    });
  }
  const passed = issues.length === 0;
  return {
    id: 'door_hinge_flush',
    passed,
    message: passed
      ? `${doorIds.length} door joint(s) align flush with hinge pivots and swing clear of cab walls.`
      : issues[0]!.message,
    targets: issues.slice(0, 6).map((i) => i.message),
    fix,
    ...(passed ? {} : { suggestedFix: issues[0]!.suggestedFix }),
  };
};

/** Evaluate hollow seat cavity clearance and A-pillar door hinge flush/swing gates. */
export const evaluateVehicleCabinGates = (
  model: CompiledModel,
  scene: AuditSceneGeometry,
  rawTelemetry?: AssetAuthoringTelemetry,
  restWorld: ReadonlyMap<string, PosedTransform> = poseBonesAt(model.scene.nodes, new Map(), 0),
): readonly [AuditGateResult, AuditGateResult] => [
  evaluateSeatCavityGate(scene, rawTelemetry, restWorld),
  evaluateDoorHingeGate(model, scene, rawTelemetry, restWorld),
];
