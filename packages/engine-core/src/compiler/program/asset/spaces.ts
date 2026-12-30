import { compareText } from '@ashfox/internal-contracts';
import { EQUIP_ALIGNMENT_ANCHORS } from '../../../../../library/sdk/spec/runtime';
import type { RigSocketAuthoringTelemetry } from '../../../model/telemetry';
import {
  spaceFitError,
  type GameSpace,
  type ModelStates,
} from '../../../../../library/sdk/spec/gameNested';
import { conjugateQuat, quatFromEulerXyzDeg } from '../../../animation/quat';
import {
  buildChannelLookup,
  composeWorldPose,
  invertMat3,
  poseBonesAt,
  worldPointOf,
  type WorldPose,
} from '../../../animation/worldPose';
import { mulMat3Vec3 } from '../../../math/affine';
import { add3, cross3, dot3, scale3, sub3 } from '../../../math/vec3';
import {
  MODEL_UNIT_METERS,
  measureModelParts,
  partBounds,
  type ModelAabb,
} from '../../../model/collider';
import { cubeFaceCorners } from '../../../model/faceTexel';
import type { Vec3 } from '../../../model/identity';
import type { AnimationClip } from '../../../model/motion';
import type { LocatorNode, SceneGraph } from '../../../model/scene';
import { rotateVec3ByQuat } from '../../../model/transform';
import { nodeReader, type GeometryContext } from './geometryPrimitives';
import {
  lowerAssetFrameToBoneTransform,
  type InstantiatedGeometryNode,
  type AssetExactFrame,
  type InstantiatedAssetIr,
  type TypedAssetHir,
  type TypedRigContract,
} from './ir';
import { NUMBER_BOUNDARY } from './value';

const meters = (v: Vec3) => scale3(v, MODEL_UNIT_METERS);

const socketCoordinates = (bone: WorldPose | undefined, frame: AssetExactFrame, pivot: Vec3) => {
  const inverse = bone && invertMat3(bone.linear);
  if (!bone || !inverse) return;
  const parent = meters(bone.pos);
  const origin = meters(pivot);
  return (point: Vec3): Vec3 => {
    const v = sub3(mulMat3Vec3(inverse, sub3(point, parent)), origin);
    return [dot3(v, frame.xAxis), dot3(v, frame.yAxis), dot3(v, frame.zAxis)];
  };
};

const exceedsSocket = (
  ir: InstantiatedAssetIr,
  id: string,
  parts: ReturnType<typeof measureModelParts>,
  local: (point: Vec3) => Vec3,
  box: ModelAabb,
) => {
  const targets = new Set(
    ir.connections.filter((c) => c.providerId === id).map((c) => c.toInstance),
  );
  const outside = (v: Vec3) =>
    local(v).some((x, i) => x < box.min[i]! - 1e-9 || x > box.max[i]! + 1e-9);
  return parts.find((p) => targets.has(p.node.id.split('/')[0]!) && p.vertices.some(outside));
};

// Measure in the attachment basis before the host pose (including its scale) is applied.
export const socketMetadata = (
  scene: SceneGraph,
  ir: InstantiatedAssetIr,
  contracts: TypedAssetHir['socketContracts'],
  rig: TypedRigContract,
) => {
  const sockets: RigSocketAuthoringTelemetry[] = [];
  let poses: ReturnType<typeof poseBonesAt> | undefined;
  let parts: ReturnType<typeof measureModelParts> | undefined;
  for (const [id, s] of [...ir.providers].sort(([a], [b]) => compareText(a, b))) {
    const frame = lowerAssetFrameToBoneTransform(s.frame);
    if (!frame || scene.nodes[s.joint]?.kind !== 'bone' || rig.anchors[id])
      return 'Missing or ambiguous socket frame ' + id;
    const box = contracts[s.contract.key]!.clearance;
    const clearance = box && { min: meters(box.min), max: meters(box.max) };
    const alignment = EQUIP_ALIGNMENT_ANCHORS.some((name) => name === id);
    let bounds: ModelAabb | undefined;
    if (alignment || clearance) {
      poses ??= poseBonesAt(scene.nodes, buildChannelLookup(null), 0);
      parts ??= measureModelParts(scene);
      const local = socketCoordinates(poses.get(s.joint), s.frame, frame.pivot);
      if (!local) return 'Singular socket parent ' + id;
      if (alignment) bounds = partBounds(parts.flatMap((p) => p.vertices.map(local)));
      if (clearance) {
        const part = exceedsSocket(ir, id, parts, local, clearance);
        if (part) return part.node.id + ' exceeds clearance of ' + id;
      }
    }
    sockets.push({
      id,
      contract: s.contract.name,
      role: s.contract.socketRole,
      capacity: s.capacity,
      assist: s.assist,
      links: s.chain ? rig.chains[s.chain]!.joints : undefined,
      jointId: s.joint,
      origin: frame.pivot,
      xAxis: s.frame.xAxis,
      upAxis: s.frame.yAxis,
      zAxis: s.frame.zAxis,
      mirror: frame.scale[0] < 0,
      clearance: clearance && { clearanceMin: clearance.min, clearanceMax: clearance.max },
      bounds: bounds && { boundsMin: bounds.min, boundsMax: bounds.max },
    });
  }
  return sockets;
};

const spaceFields = (r: ReturnType<typeof nodeReader>) => ({
  text(key: string) {
    const value = r.props.get(key)?.value;
    return value?.kind === 'string' ? value.value : undefined;
  },
  vector: (key: string) => meters(r.optVec3(key, 'vec3<unit>', null) ?? [0, 0, 0]),
  number: (key: string, unit: 'unit' | 'second') =>
    r.props.has(key) ? (r.num(r.props.get(key), unit, NUMBER_BOUNDARY) ?? 0) : 0,
});

export const lowerSpace = (
  ctx: GeometryContext,
  node: InstantiatedGeometryNode,
  locator: LocatorNode,
  rig: TypedRigContract,
  spaces: GameSpace[],
): LocatorNode => {
  const r = nodeReader(ctx, node);
  if (![...r.props.keys()].some((k) => !['at', 'rotate', 'visible'].includes(k))) return locator;
  const fail = (msg: string) => {
    ctx.fail(node, 'asset.invalid-space', msg);
    return locator;
  };
  const { text, vector, number } = spaceFields(r);
  const role = text('role'),
    bone = locator.parentId;
  if (!bone || (role !== 'cargo' && role !== 'seat'))
    return fail('A usable locator requires a bone and role "seat" or "cargo".');
  const frame = text('frame');
  let transform = locator.transform;
  if (frame !== undefined) {
    const socket = rig.sockets[frame],
      anchor = rig.anchors[frame];
    if (
      Boolean(socket) === Boolean(anchor) ||
      r.props.has('at') ||
      r.props.has('rotate') ||
      (socket ?? anchor)?.joint !== bone
    )
      return fail('Use one anchor or socket on the parent joint without another transform.');
    const placed = socket && lowerAssetFrameToBoneTransform(socket.frame);
    if (socket && !placed) return fail('Invalid socket frame.');
    transform = {
      ...transform,
      position: placed?.pivot ?? anchor!.offset,
      rotation: placed?.rotation ?? transform.rotation,
      scale: placed?.scale ?? transform.scale,
    };
  } else if (!r.props.has('at')) return fail('Supply the floor centre with at or a rig frame.');
  const clip = text('clip'),
    state = text('state');
  if (state !== undefined && r.props.has('time')) return fail('A state has no sample time.');
  const space: GameSpace = {
    id: locator.id,
    bone,
    role,
    origin: meters(transform.position),
    rotation: transform.rotation,
    mirror: transform.scale[0] < 0,
    capacity: vector('capacity'),
    load: vector('load'),
    lift: number('lift', 'unit') * MODEL_UNIT_METERS,
    entry: vector('entry'),
    exit: vector('exit'),
    ...(state !== undefined ? { state } : {}),
    ...(clip !== undefined ? { clip } : {}),
    time: number('time', 'second'),
  };
  const issue = spaceFitError(space);
  if (issue) return fail(issue);
  spaces.push(space);
  return { ...locator, transform };
};

const zero: Vec3 = [0, 0, 0];
const EPS = 1e-9;
const axes: readonly Vec3[] = [
  [1, 0, 0],
  [0, 1, 0],
  [0, 0, 1],
];
const corners = ({ min, max }: ModelAabb) => [
  ...cubeFaceCorners('north', min, max),
  ...cubeFaceCorners('south', min, max),
];
const occupied = ([x, y, z]: Vec3, from: Vec3, to: Vec3): ModelAabb => {
  const { min, max } = partBounds([from, to]);
  return { min: add3(min, [-x / 2, 0, -z / 2]), max: add3(max, [x / 2, y, z / 2]) };
};

// Separating axes of a convex solid and a swept axis-aligned box. The vertex
// pairs include every edge, triples include every face, and extra axes are safe.
const intersects = (points: readonly Vec3[], box: ModelAabb, outward: Vec3 = zero) => {
  const other = corners(box);
  const separated = (axis: Vec3) => {
    const length = Math.hypot(...axis);
    if (length < EPS * EPS) return false;
    const project = (v: Vec3) => dot3(v, axis) / length;
    const a = points.map(project),
      b = other.map(project);
    const travel = dot3(outward, axis) / length;
    return (
      (travel >= -EPS && Math.max(...a) <= Math.min(...b) + EPS) ||
      (travel <= EPS && Math.max(...b) <= Math.min(...a) + EPS)
    );
  };
  if (axes.some(separated)) return false;
  for (const [i, p] of points.entries()) {
    for (let j = i + 1; j < points.length; j++) {
      const edge = sub3(points[j]!, p);
      if (axes.some((axis) => separated(cross3(axis, edge)))) return false;
      for (let k = j + 1; k < points.length; k++) {
        if (separated(cross3(edge, sub3(points[k]!, p)))) return false;
      }
    }
  }
  return true;
};

// Remove each convex support face from the still-uncovered footprint. Seams
// between boards are allowed, but even an off-centre hole leaves a polygon.
type Polygon = readonly Vec3[];
const subtractFace = (polygon: Polygon, face: Polygon): Polygon[] => {
  const remaining: Polygon[] = [];
  let inside = polygon;
  for (const [i, a] of face.entries()) {
    const b = face[(i + 1) % face.length]!;
    const delta = sub3(b, a);
    const tolerance = EPS * Math.hypot(...delta);
    const distance = (p: Vec3) => {
      const d = delta[0] * (p[2] - a[2]) - delta[2] * (p[0] - a[0]);
      return Math.abs(d) <= tolerance ? 0 : d;
    };
    const keep: Vec3[] = [],
      outside: Vec3[] = [];
    let prev = inside[inside.length - 1]!;
    let from = distance(prev);
    let hasInside = false,
      hasOutside = false;
    for (const p of inside) {
      const to = distance(p);
      if (from * to < 0) {
        const hit = add3(prev, scale3(sub3(p, prev), from / (from - to)));
        keep.push(hit);
        outside.push(hit);
      }
      // Both halves need the endpoints of the cut, including existing vertices.
      if (to >= 0) keep.push(p);
      if (to <= 0) outside.push(p);
      hasInside ||= to > 0;
      hasOutside ||= to < 0;
      prev = p;
      from = to;
    }
    if (!hasOutside) continue;
    remaining.push(outside);
    if (!hasInside) break;
    inside = keep;
  }
  return remaining;
};

const uncover = (gaps: Polygon[], points: readonly Vec3[]) => {
  if (!gaps.length || points.some((p) => p[1] > EPS)) return gaps;
  const top = points.filter((p) => Math.abs(p[1]) <= EPS);
  if (top.length < 3) return gaps;
  const center = scale3(top.reduce(add3), 1 / top.length);
  const angle = (p: Vec3) => Math.atan2(p[2] - center[2], p[0] - center[0]);
  top.sort((a, b) => angle(a) - angle(b));
  return gaps.flatMap((gap) => subtractFace(gap, top));
};

const spacePoses = (
  space: GameSpace,
  scene: SceneGraph,
  clips: Readonly<Record<string, AnimationClip>>,
  states?: ModelStates,
) => {
  const clip = Object.values(clips).find(
    (c) => space.clip !== undefined && c.actions?.includes(space.clip),
  );
  if ((space.clip !== undefined && !clip) || space.time > (clip?.durationSeconds ?? 0))
    return 'Invalid access clip or time';
  const poses = new Map(poseBonesAt(scene.nodes, buildChannelLookup(clip ?? null), space.time));
  if (space.state !== undefined && !states) return 'Unknown access state';
  if (!states || clip) return poses;
  const held = states.poses.find((p) =>
    space.state === undefined ? p.code === states.initial : p.name === space.state,
  );
  if (!held) return 'Unknown access state';
  for (const [i, { joint, motion }] of states.parts.entries()) {
    const base = poses.get(joint);
    if (!base) return 'Missing rigid part';
    const v: [number, number, number] = [0, 0, 0];
    v['xyz'.indexOf(motion.slice(-1))] = held.values[i]!;
    const slide = motion.startsWith('slide');
    poses.set(
      joint,
      composeWorldPose(base, slide ? v : zero, quatFromEulerXyzDeg(slide ? zero : v), [1, 1, 1]),
    );
  }
  return poses;
};

const checkSpace = (
  space: GameSpace,
  scene: SceneGraph,
  clips: Readonly<Record<string, AnimationClip>>,
  parts: ReturnType<typeof measureModelParts>,
  states?: ModelStates,
): string | null => {
  const poses = spacePoses(space, scene, clips, states);
  if (typeof poses === 'string') return poses;
  const parent = poses.get(space.bone);
  const inverse = parent && invertMat3(parent.linear);
  if (!parent || !inverse) return 'Missing or singular parent frame';
  const rotate = conjugateQuat(quatFromEulerXyzDeg(space.rotation));
  const lifted: Vec3 = [0, space.lift, 0];
  const interior = occupied(space.capacity, zero, zero);
  // A port must lead outside even when the named endpoint is still under a lid.
  const rise = occupied(space.load, zero, lifted);
  const routes = [space.entry, space.exit].map((offset) => ({
    box: occupied(space.load, lifted, add3(lifted, offset)),
    outward: offset.map(Math.sign) as [number, number, number],
  }));
  const base = occupied(space.load, zero, zero);
  let gaps: Polygon[] = [cubeFaceCorners('down', base.min, base.max)];
  for (const part of parts) {
    if (part.node.kind === 'plane') continue;
    const pose = poses.get(part.node.parentId!);
    if (!pose) return 'Missing solid parent';
    const points = part.local.map((p) => {
      const local = mulMat3Vec3(inverse, sub3(worldPointOf(pose, p), parent.pos));
      const v = rotateVec3ByQuat(sub3(meters(local), space.origin), rotate);
      return space.mirror ? ([-v[0], v[1], v[2]] as Vec3) : v;
    });
    if (intersects(points, interior)) return 'Occupied interior at ' + part.node.id;
    if (
      intersects(points, rise) ||
      routes.some(({ box, outward }) => intersects(points, box, outward))
    )
      return 'Obstructed access at ' + part.node.id;
    gaps = uncover(gaps, points);
  }
  return gaps.length ? 'Unsupported floor' : null;
};

export const spaceIssue = (
  scene: SceneGraph,
  clips: Readonly<Record<string, AnimationClip>>,
  spaces: readonly GameSpace[],
  states?: ModelStates,
) => {
  if (!spaces.length) return null;
  const parts = measureModelParts(scene);
  for (const space of spaces) {
    const issue = checkSpace(space, scene, clips, parts, states);
    if (issue) return space.id + ': ' + issue;
  }
  return null;
};
