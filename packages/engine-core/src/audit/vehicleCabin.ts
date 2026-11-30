import { compareText } from '@ashfox/internal-contracts';
import { add3, mul3 } from '../math/vec3';
import type { CompiledModel } from '../model/compiled';
import type { Vec3 } from '../model/identity';
import type { AssetAuthoringTelemetry } from '../model/telemetry';
import { boneIsOrDescendsFrom, pointDistanceToObb, pointInsideObb } from './anatomy';
import type { AuditGateId, AuditGateResult } from './contract';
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

const checkSeatClearance = (
  seat: SeatTarget,
  opaqueSolids: readonly AuditObb[],
  restWorld: ReadonlyMap<string, PosedTransform>,
): string | null => {
  const pose = restWorld.get(seat.jointId);
  if (!pose) return `${seat.label}: owning joint "${seat.jointId}" missing from compiled scene.`;
  const seatWorld = add3(pose.pos, rotateVec(pose.quat, mul3(seat.localOffset, pose.scale)));
  for (const dy of SEAT_PROBE_HEIGHTS) {
    const localUp: Vec3 = [seat.upAxis[0] * dy, seat.upAxis[1] * dy, seat.upAxis[2] * dy];
    const probe = add3(seatWorld, rotateVec(pose.quat, localUp));
    const blocker = opaqueSolids.find((s) => pointInsideObb(probe[0], probe[1], probe[2], s));
    if (blocker) {
      return `${seat.label}: cabin clearance (+${dy.toFixed(1)}u) is buried inside opaque solid "${blocker.nodeId}".`;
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
    .filter((msg): msg is string => msg !== null);
  const passed = issues.length === 0;
  return {
    id: 'seat_cavity_clearance',
    passed,
    message: passed
      ? `${seats.length} seat anchor/socket volume(s) have open head and chest clearance.`
      : issues[0]!,
    targets: issues.slice(0, 6),
    fix,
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

const checkDoorHingeTouch = (
  doorId: string,
  solids: readonly AuditObb[],
  boneParents: ReadonlyMap<string, string | null> | undefined,
  restWorld: ReadonlyMap<string, PosedTransform>,
): string | null => {
  const owned = solids.filter((s) => boneIsOrDescendsFrom(s.parentId, doorId, boneParents));
  if (owned.length === 0) return `${doorId}: door joint has no solid geometry.`;
  const hinge = restWorld.get(doorId)?.pos ?? [0, 0, 0];
  const minDist = Math.min(...owned.map((s) => pointDistanceToObb(hinge, s)));
  if (minDist > MAX_DOOR_HINGE_DIST) {
    return `${doorId}: door geometry is ${minDist.toFixed(2)}u from hinge pivot (max ${MAX_DOOR_HINGE_DIST.toFixed(2)}u).`;
  }
  return null;
};

const checkDoorPoseClearance = (
  label: string,
  doorObbs: readonly AuditObb[],
  cabObbs: readonly AuditObb[],
  restWorld: ReadonlyMap<string, PosedTransform>,
  posedWorld: ReadonlyMap<string, PosedTransform>,
): string | null => {
  const posedCab = cabObbs.map((c) => transformObb(c, restWorld, posedWorld));
  for (const d of doorObbs) {
    const pd = transformObb(d, restWorld, posedWorld);
    for (const c of posedCab) {
      const depth = obbPenetrationDepth(pd, c);
      if (depth > MAX_DOOR_CLIP_DEPTH) {
        return `${pd.nodeId} clips ${c.nodeId} by ${depth.toFixed(2)}u at ${label} (max ${MAX_DOOR_CLIP_DEPTH.toFixed(2)}u).`;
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
): string | null => {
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
    .filter((msg): msg is string => msg !== null);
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
      : issues[0]!,
    targets: issues.slice(0, 6),
    fix,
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
