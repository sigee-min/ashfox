import { compareText } from '@ashfox/internal-contracts';
import { conjugateQuat } from '../animation/quat';
import { add3, mul3 } from '../math/vec3';
import type { CompiledModel } from '../model/compiled';
import type { Vec3 } from '../model/identity';
import type { AssetAuthoringTelemetry } from '../model/telemetry';
import {
  boneIsOrDescendsFrom,
  closestPointOnObb,
  pointDistanceToObb,
  pointInsideObb,
} from './anatomy';
import { round2, type AuditGateId, type AuditGateResult, type AuditSuggestedFix } from './contract';
import type { AuditObb, AuditSceneGeometry } from './geometry';
import {
  buildChannelLookup,
  collectClipSampleTimes,
  poseBonesAt,
  rotateVec,
  transformObb,
  type PosedTransform,
} from './poseObb';
import { obbPenetrationDepth } from './silhouette';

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
    if (a.id.startsWith('seat_')) {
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

const invPoseDelta = (
  worldDelta: readonly [number, number, number],
  pose: PosedTransform,
): readonly [number, number, number] => {
  const unrot = rotateVec(conjugateQuat(pose.quat), worldDelta);
  const sx = Math.abs(pose.scale[0]) > 1e-6 ? unrot[0] / pose.scale[0] : unrot[0];
  const sy = Math.abs(pose.scale[1]) > 1e-6 ? unrot[1] / pose.scale[1] : unrot[1];
  const sz = Math.abs(pose.scale[2]) > 1e-6 ? unrot[2] / pose.scale[2] : unrot[2];
  return [round2(sx), round2(sy), round2(sz)];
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
  const seatWorld = add3(pose.pos, rotateVec(pose.quat, mul3(seat.localOffset, pose.scale)));
  for (const dy of SEAT_PROBE_HEIGHTS) {
    const localUp: Vec3 = [seat.upAxis[0] * dy, seat.upAxis[1] * dy, seat.upAxis[2] * dy];
    const probe = add3(seatWorld, rotateVec(pose.quat, localUp));
    const blocker = opaqueSolids.find((s) => pointInsideObb(probe[0], probe[1], probe[2], s));
    if (blocker) {
      const delta = invPoseDelta(obbExitDelta(probe, blocker), pose);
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
    if (
      seatSocketIds.has(conn.fromPort) ||
      conn.fromPort.startsWith('seat_') ||
      conn.fromPort.endsWith('_seat')
    ) {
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
    'Replace solid cab blocks with a hollow cabin shell (floor, firewall, pillars, roof) and align seat_* / SeatMount to open seat cushions.';
  const seats = collectSeatTargets(rawTelemetry);
  if (seats.length === 0) {
    return skipGate(
      'seat_cavity_clearance',
      'No seat_* anchors or SeatMount sockets declared.',
      fix,
    );
  }
  const occupantRoots = collectSeatOccupantRoots(rawTelemetry);
  const opaqueSolids = scene.obbs.filter(
    (o) => !o.isPlane && o.opaque && !isOwnedByAny(o.parentId, occupantRoots, scene.boneParents),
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
    .filter((b) => b.role === 'door')
    .map((b) => b.boneId)
    .sort(compareText);

const isOwnedByAny = (
  parentId: string | null,
  roots: ReadonlySet<string>,
  boneParents: ReadonlyMap<string, string | null> | undefined,
): boolean => {
  for (const id of roots) {
    if (boneIsOrDescendsFrom(parentId, id, boneParents)) return true;
  }
  return false;
};

const obbExtentAlong = (obb: AuditObb, ax: Vec3): number =>
  obb.half[0] * Math.abs(obb.ax[0] * ax[0] + obb.ax[1] * ax[1] + obb.ax[2] * ax[2]) +
  obb.half[1] * Math.abs(obb.ay[0] * ax[0] + obb.ay[1] * ax[1] + obb.ay[2] * ax[2]) +
  obb.half[2] * Math.abs(obb.az[0] * ax[0] + obb.az[1] * ax[1] + obb.az[2] * ax[2]);

const doorClipDelta = (
  door: AuditObb,
  cab: AuditObb,
  depth: number,
): readonly [number, number, number] => {
  const dx = door.center[0] - cab.center[0];
  const dy = door.center[1] - cab.center[1];
  const dz = door.center[2] - cab.center[2];
  const candidates: readonly Vec3[] = [door.ax, door.ay, door.az, cab.ax, cab.ay, cab.az];
  let bestAxis: Vec3 = [1, 0, 0];
  let bestOverlap = Infinity;
  for (const ax of candidates) {
    const overlap =
      obbExtentAlong(door, ax) +
      obbExtentAlong(cab, ax) -
      Math.abs(dx * ax[0] + dy * ax[1] + dz * ax[2]);
    if (overlap > 0 && overlap < bestOverlap) {
      bestOverlap = overlap;
      bestAxis = ax;
    }
  }
  const sign = dx * bestAxis[0] + dy * bestAxis[1] + dz * bestAxis[2] >= 0 ? 1 : -1;
  const step = Number.isFinite(bestOverlap) ? bestOverlap : depth;
  return [
    round2(bestAxis[0] * sign * step),
    round2(bestAxis[1] * sign * step),
    round2(bestAxis[2] * sign * step),
  ];
};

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
  let closest = owned[0]!;
  let minDist = pointDistanceToObb(hinge, closest);
  for (let i = 1; i < owned.length; i += 1) {
    const d = pointDistanceToObb(hinge, owned[i]!);
    if (d < minDist) {
      minDist = d;
      closest = owned[i]!;
    }
  }
  if (minDist > MAX_DOOR_HINGE_DIST) {
    const near = closestPointOnObb(hinge, closest);
    const delta: readonly [number, number, number] = [
      round2(near[0] - hinge[0]),
      round2(near[1] - hinge[1]),
      round2(near[2] - hinge[2]),
    ];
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

const checkDoorPoseClearance = (
  label: string,
  doorObbs: readonly AuditObb[],
  cabObbs: readonly AuditObb[],
  restWorld: ReadonlyMap<string, PosedTransform>,
  posedWorld: ReadonlyMap<string, PosedTransform>,
): CabinIssue | null => {
  const posedCab = cabObbs.map((c) => transformObb(c, restWorld, posedWorld));
  for (const d of doorObbs) {
    const pd = transformObb(d, restWorld, posedWorld);
    for (const c of posedCab) {
      const depth = obbPenetrationDepth(pd, c);
      if (depth > MAX_DOOR_CLIP_DEPTH) {
        const delta = doorClipDelta(pd, c, depth);
        return {
          message: `${pd.nodeId} clips ${c.nodeId} by ${depth.toFixed(2)}u at ${label} (max ${MAX_DOOR_CLIP_DEPTH.toFixed(2)}u).`,
          suggestedFix: {
            target: pd.nodeId,
            field: 'origin',
            delta,
            hint: `Shift "${pd.nodeId}" or hinge by (${delta[0]}u, ${delta[1]}u, ${delta[2]}u) to clear "${c.nodeId}" at ${label}.`,
          },
        };
      }
    }
  }
  return null;
};

const checkDoorClearanceAcrossClips = (
  model: CompiledModel,
  doorSolids: readonly AuditObb[],
  cabSolids: readonly AuditObb[],
  restWorld: ReadonlyMap<string, PosedTransform>,
): CabinIssue | null => {
  if (doorSolids.length === 0 || cabSolids.length === 0) return null;
  const restHit = checkDoorPoseClearance('rest', doorSolids, cabSolids, restWorld, restWorld);
  if (restHit) return restHit;
  for (const clip of Object.values(model.animations)) {
    const chMap = buildChannelLookup(clip);
    for (const t of collectClipSampleTimes(clip)) {
      const posed = poseBonesAt(model.scene.nodes, chMap, t);
      const hit = checkDoorPoseClearance(
        `${clip.name}@${t.toFixed(2)}s`,
        doorSolids,
        cabSolids,
        restWorld,
        posed,
      );
      if (hit) return hit;
    }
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
  const doorSolids = solids.filter((s) => isOwnedByAny(s.parentId, doorSet, scene.boneParents));
  const cabSolids = solids.filter(
    (s) => s.opaque && !isOwnedByAny(s.parentId, doorSet, scene.boneParents),
  );
  const clipIssue = checkDoorClearanceAcrossClips(model, doorSolids, cabSolids, restWorld);
  if (clipIssue) issues.push(clipIssue);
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
  model: CompiledModel | undefined,
  scene: AuditSceneGeometry,
  rawTelemetry?: AssetAuthoringTelemetry,
): readonly [AuditGateResult, AuditGateResult] => {
  if (!model) {
    return [
      skipGate('seat_cavity_clearance', 'Seat cavity clearance skipped (no compiled model).', ''),
      skipGate('door_hinge_flush', 'Door hinge flush check skipped (no compiled model).', ''),
    ];
  }
  const restWorld = poseBonesAt(model.scene.nodes, new Map(), 0);
  return [
    evaluateSeatCavityGate(scene, rawTelemetry, restWorld),
    evaluateDoorHingeGate(model, scene, rawTelemetry, restWorld),
  ];
};
