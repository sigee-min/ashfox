import { freeze } from '../immutable';
import { add3, mul3, sub3 } from '../math/vec3';
import { effectivelyVisibleGraphNodeIds } from '../sceneVisibility';
import { compareText } from '@ashfox/internal-contracts';
import { runGreedyMergePass, type GreedyCluster } from './colliderHeap';
import type { CompiledModel } from './compiled';
import { isExpressionVariantNode } from './expression';
import {
  evaluateModelHitZones,
  type CompiledHitZone,
  type ModelHitZone,
  type VisiblePartBox,
} from './hitzone';
import type { Vec3 } from './identity';
import type { AnimationClip } from './motion';
import { primitiveLocalVertices } from './primitives';
import {
  cubeGeometryPivot,
  cubeGeometryRotation,
  cubeUnrotatedBounds,
  nodeOrigin,
  type CubeNode,
  type SceneGraph,
  type SceneNode,
} from './scene';
import type { AssetAuthoringTelemetry } from './telemetry';
import { canonicalRotatePoint } from './transform';

export interface ModelAabb {
  readonly min: Vec3;
  readonly max: Vec3;
}

interface ModelCapsuleCollider {
  readonly shape: 'capsule';
  readonly axis: 'y';
  readonly center: Vec3;
  readonly radius: number;
  readonly height: number;
}

interface ModelBoxCollider {
  readonly shape: 'box';
  readonly center: Vec3;
  readonly size: Vec3;
  readonly min: Vec3;
  readonly max: Vec3;
}

export type ModelCollider = ModelCapsuleCollider | ModelBoxCollider;

export interface ModelColliderSet {
  readonly profile: 'creature' | 'prop' | 'block';
  readonly aabb: ModelAabb;
  readonly colliders: readonly ModelCollider[];
  readonly hitzones?: readonly ModelHitZone[];
}

const UNIT_SCALE = 1 / 16;
const roundMetric = (v: number): number => Math.round(v * 10000) / 10000;

const cubeLocalVerts = (node: CubeNode): readonly Vec3[] => {
  const b = cubeUnrotatedBounds(node);
  const p = cubeGeometryPivot(node);
  const rot = cubeGeometryRotation(node);
  const pts: Vec3[] = [];
  for (const x of [b.from[0] - node.inflate, b.to[0] + node.inflate]) {
    for (const y of [b.from[1] - node.inflate, b.to[1] + node.inflate]) {
      for (const z of [b.from[2] - node.inflate, b.to[2] + node.inflate]) {
        const rel = sub3([x, y, z], p);
        pts.push(
          node.geometryMode === 'oriented-box' ? add3(canonicalRotatePoint(rel, rot), p) : rel,
        );
      }
    }
  }
  return pts;
};

const nodeLocalVerts = (node: SceneNode): readonly Vec3[] => {
  if (node.kind === 'cube') return cubeLocalVerts(node);
  if (node.kind === 'plane') {
    const { uAxis: u, vAxis: v, normal: n } = node.basis;
    const p = node.transform.pivot;
    const pts: Vec3[] = [];
    for (const x of [0, node.size[0]]) {
      for (const y of [0, node.size[1]]) {
        pts.push([
          u[0] * (x - p[0]) + v[0] * (y - p[1]) - n[0] * p[2],
          u[1] * (x - p[0]) + v[1] * (y - p[1]) - n[1] * p[2],
          u[2] * (x - p[0]) + v[2] * (y - p[1]) - n[2] * p[2],
        ]);
      }
    }
    return pts;
  }
  if (node.kind === 'taper' || node.kind === 'wedge' || node.kind === 'cylinder') {
    return primitiveLocalVertices(node).map((pt) => sub3(pt, node.transform.pivot));
  }
  return [];
};

export interface MeasuredPart extends VisiblePartBox {
  readonly vertices: readonly Vec3[];
}
const measurePart = (
  node: SceneNode,
  nodes: Readonly<Record<string, SceneNode>>,
  unitScale: number,
): MeasuredPart | null => {
  const verts = nodeLocalVerts(node);
  if (verts.length === 0) return null;
  const chain: SceneNode[] = [];
  for (let cur: SceneNode | undefined = node; cur && chain.length < 128;) {
    chain.push(cur);
    cur = cur.parentId ? nodes[cur.parentId] : undefined;
  }
  const min: [number, number, number] = [Infinity, Infinity, Infinity];
  const max: [number, number, number] = [-Infinity, -Infinity, -Infinity];
  const vertices: Vec3[] = [];
  for (const local of verts) {
    let pt = local;
    for (let i = 0; i < chain.length; i += 1) {
      const owner = chain[i]!;
      const parent = chain[i + 1];
      const tr = sub3(nodeOrigin(owner), parent ? nodeOrigin(parent) : [0, 0, 0]);
      pt = add3(
        canonicalRotatePoint(mul3(pt, owner.transform.scale), owner.transform.rotation),
        tr,
      );
    }
    vertices.push([pt[0] * unitScale, pt[1] * unitScale, pt[2] * unitScale]);
    for (let a = 0; a < 3; a += 1) {
      min[a] = Math.min(min[a]!, pt[a]! * unitScale);
      max[a] = Math.max(max[a]!, pt[a]! * unitScale);
    }
  }
  return {
    node,
    vertices,
    box: {
      min: [roundMetric(min[0]), roundMetric(min[1]), roundMetric(min[2])],
      max: [roundMetric(max[0]), roundMetric(max[1]), roundMetric(max[2])],
    },
  };
};

const unionAabbs = (boxes: readonly ModelAabb[]): ModelAabb => {
  if (boxes.length === 0) {
    return freeze({ min: freeze([0, 0, 0] as Vec3), max: freeze([0, 0, 0] as Vec3) });
  }
  const min: [number, number, number] = [Infinity, Infinity, Infinity];
  const max: [number, number, number] = [-Infinity, -Infinity, -Infinity];
  for (const box of boxes) {
    for (let i = 0; i < 3; i += 1) {
      min[i] = Math.min(min[i]!, box.min[i]!);
      max[i] = Math.max(max[i]!, box.max[i]!);
    }
  }
  return freeze({
    min: freeze([roundMetric(min[0]), roundMetric(min[1]), roundMetric(min[2])] as Vec3),
    max: freeze([roundMetric(max[0]), roundMetric(max[1]), roundMetric(max[2])] as Vec3),
  });
};

const boxColliderFromAabb = (box: ModelAabb): ModelBoxCollider => {
  const sx = roundMetric(Math.max(0.01, box.max[0] - box.min[0]));
  const sy = roundMetric(Math.max(0.01, box.max[1] - box.min[1]));
  const sz = roundMetric(Math.max(0.01, box.max[2] - box.min[2]));
  const cx = roundMetric((box.min[0] + box.max[0]) * 0.5);
  const cy = roundMetric((box.min[1] + box.max[1]) * 0.5);
  const cz = roundMetric((box.min[2] + box.max[2]) * 0.5);
  return freeze({
    shape: 'box' as const,
    center: freeze([cx, cy, cz] as Vec3),
    size: freeze([sx, sy, sz] as Vec3),
    min: box.min,
    max: box.max,
  });
};

const pointInAabb = (p: Vec3, box: ModelAabb, pad = 0): boolean =>
  p[0] >= box.min[0] - pad &&
  p[0] <= box.max[0] + pad &&
  p[1] >= box.min[1] - pad &&
  p[1] <= box.max[1] + pad &&
  p[2] >= box.min[2] - pad &&
  p[2] <= box.max[2] + pad;

const transformJointLocalPoint = (
  jointId: string,
  localPt: Vec3,
  nodes: Readonly<Record<string, SceneNode>>,
  unitScale: number,
): Vec3 | null => {
  const start = nodes[jointId];
  if (!start) return null;
  let pt = localPt;
  for (let cur: SceneNode | undefined = start, steps = 0; cur && steps < 128; steps += 1) {
    const parent: SceneNode | undefined = cur.parentId ? nodes[cur.parentId] : undefined;
    const tr = sub3(nodeOrigin(cur), parent ? nodeOrigin(parent) : [0, 0, 0]);
    pt = add3(canonicalRotatePoint(mul3(pt, cur.transform.scale), cur.transform.rotation), tr);
    cur = parent;
  }
  return [pt[0] * unitScale, pt[1] * unitScale, pt[2] * unitScale];
};

const collectSeatCavityProbes = (
  nodes: Readonly<Record<string, SceneNode>>,
  unitScale: number,
  telemetry?: AssetAuthoringTelemetry,
): Vec3[] => {
  const probes: Vec3[] = [];
  if (!telemetry) return probes;
  const pushSeat = (jointId: string, origin: Vec3, upAxis: Vec3): void => {
    for (const dy of [2.5, 4.5, 6.5]) {
      const world = transformJointLocalPoint(
        jointId,
        [origin[0] + upAxis[0] * dy, origin[1] + upAxis[1] * dy, origin[2] + upAxis[2] * dy],
        nodes,
        unitScale,
      );
      if (world) probes.push(world);
    }
  };
  for (const a of telemetry.anchors ?? []) {
    if (a.id.startsWith('seat_')) pushSeat(a.jointId, a.offset, [0, 1, 0]);
  }
  for (const s of telemetry.rigSockets ?? []) {
    if (s.contract === 'SeatMount') pushSeat(s.jointId, s.origin, s.upAxis ?? [0, 1, 0]);
  }
  return probes;
};

const inAxisSlab = (p: Vec3, b: ModelAabb, skipAxis: 0 | 1 | 2): boolean => {
  for (let k = 0; k < 3; k += 1) {
    if (k !== skipAxis && (p[k]! < b.min[k]! || p[k]! > b.max[k]!)) return false;
  }
  return true;
};

const updateBoxAxisHits = (
  p: Vec3,
  b: ModelAabb,
  hits: [boolean, boolean, boolean, boolean, boolean, boolean],
): void => {
  for (const ax of [0, 1, 2] as const) {
    if (!inAxisSlab(p, b, ax)) continue;
    if (b.max[ax] <= p[ax]) hits[ax * 2] = true;
    if (b.min[ax] >= p[ax]) hits[ax * 2 + 1] = true;
  }
};

const isPointHollowEnclosed = (p: Vec3, boxes: readonly ModelAabb[]): boolean => {
  const hits: [boolean, boolean, boolean, boolean, boolean, boolean] = [
    false,
    false,
    false,
    false,
    false,
    false,
  ];
  for (const b of boxes) {
    if (pointInAabb(p, b, 1e-4)) return false;
    updateBoxAxisHits(p, b, hits);
  }
  const walls = Number(hits[0]) + Number(hits[1]) + Number(hits[4]) + Number(hits[5]);
  return (hits[2] && hits[3] && walls >= 3) || (hits[2] && walls === 4);
};

const collectGeometricHollowProbes = (boxes: readonly ModelAabb[], aabb: ModelAabb): Vec3[] => {
  if (boxes.length < 4) return [];
  const probes: Vec3[] = [];
  const steps = 7;
  for (let ix = 1; ix <= steps; ix += 1) {
    const x = aabb.min[0] + ((aabb.max[0] - aabb.min[0]) * ix) / (steps + 1);
    for (let iy = 1; iy <= steps; iy += 1) {
      const y = aabb.min[1] + ((aabb.max[1] - aabb.min[1]) * iy) / (steps + 1);
      for (let iz = 1; iz <= steps; iz += 1) {
        const z = aabb.min[2] + ((aabb.max[2] - aabb.min[2]) * iz) / (steps + 1);
        const pt: Vec3 = [x, y, z];
        if (isPointHollowEnclosed(pt, boxes)) probes.push(pt);
      }
    }
  }
  return probes;
};

const sealsCavityProbe = (
  union: ModelAabb,
  a: ModelAabb,
  b: ModelAabb,
  probes: readonly Vec3[],
): boolean => {
  for (const p of probes) {
    if (pointInAabb(p, union, 1e-4) && !pointInAabb(p, a, 1e-4) && !pointInAabb(p, b, 1e-4)) {
      return true;
    }
  }
  return false;
};

const animatedBoneSet = (
  animations?: Readonly<Record<string, AnimationClip>>,
): ReadonlySet<string> =>
  new Set(
    Object.values(animations ?? {}).flatMap((clip) =>
      Object.values(clip.channels).map((ch) => ch.targetNodeId),
    ),
  );

const boneGroupForNode = (
  node: SceneNode,
  nodes: Readonly<Record<string, SceneNode>>,
  animBones: ReadonlySet<string>,
): string => {
  for (let cur: SceneNode | undefined = node, steps = 0; cur && steps < 128; steps += 1) {
    if (cur.kind === 'bone' && animBones.has(cur.id)) return cur.id;
    cur = cur.parentId ? nodes[cur.parentId] : undefined;
  }
  return '__static__';
};

const mergeTwoAabbs = (a: ModelAabb, b: ModelAabb): ModelAabb => unionAabbs([a, b]);

const mergeCompoundAabbs = (
  entries: readonly VisiblePartBox[],
  nodes: Readonly<Record<string, SceneNode>>,
  animBones: ReadonlySet<string>,
  probes: readonly Vec3[],
): readonly ModelAabb[] => {
  let work: GreedyCluster[] = entries.map((e) => ({
    box: e.box,
    boneGroup: boneGroupForNode(e.node, nodes, animBones),
  }));
  work = runGreedyMergePass(work, probes, 0.02, 1.35, 1, sealsCavityProbe, mergeTwoAabbs);
  if (work.length > 8) {
    work = runGreedyMergePass(work, probes, 0.05, 2.2, 8, sealsCavityProbe, mergeTwoAabbs);
  }
  return work.map((c) => c.box);
};

const buildCapsuleFromAabb = (aabb: ModelAabb): ModelCapsuleCollider => {
  const dx = Math.max(0.01, aabb.max[0] - aabb.min[0]);
  const dy = Math.max(0.01, aabb.max[1] - aabb.min[1]);
  const dz = Math.max(0.01, aabb.max[2] - aabb.min[2]);
  const radius = roundMetric(Math.max(0.01, Math.min(Math.max(dx, dz) * 0.5, dy * 0.5)));
  const height = roundMetric(Math.max(dy, radius * 2));
  const center: Vec3 = [
    roundMetric((aabb.min[0] + aabb.max[0]) * 0.5),
    roundMetric((aabb.min[1] + aabb.max[1]) * 0.5),
    roundMetric((aabb.min[2] + aabb.max[2]) * 0.5),
  ];
  return freeze({
    shape: 'capsule' as const,
    axis: 'y' as const,
    center: freeze(center),
    radius,
    height,
  });
};

const normalizeColliderProfile = (
  profile: CompiledModel['profile'],
): 'creature' | 'prop' | 'block' => {
  if (profile === 'creature') return 'creature';
  if (profile === 'block') return 'block';
  return 'prop';
};

export const measureModelParts = (scene: SceneGraph): readonly MeasuredPart[] => {
  const partEntries: MeasuredPart[] = [];
  const visible = effectivelyVisibleGraphNodeIds(scene);
  const ordered = Object.values(scene.nodes).sort((a, b) => compareText(a.id, b.id));
  for (const node of ordered) {
    if (node.kind === 'bone' || node.kind === 'locator') continue;
    if (isExpressionVariantNode(node) && node.transform.scale.some((s) => Math.abs(s) <= 1e-6)) {
      continue;
    }
    if (!visible.has(node.id)) continue;
    const part = measurePart(node, scene.nodes, UNIT_SCALE);
    if (part) partEntries.push(part);
  }
  return partEntries;
};

/**
 * Fit deterministic physics colliders to compiled model geometry in meters
 * (`capsule` + root AABB for creatures; tight `box` collider(s) + root AABB for props/blocks).
 */
export const computeModelColliders = (
  model: ColliderInput,
  telemetry?: AssetAuthoringTelemetry,
): ModelColliderSet => measureModelPhysics(model, telemetry).colliders;

type ColliderInput = Readonly<{
  scene: SceneGraph;
  profile?: CompiledModel['profile'];
  hitzones?: readonly CompiledHitZone[];
  animations?: Readonly<Record<string, AnimationClip>>;
}>;

export const measureModelPhysics = (model: ColliderInput, telemetry?: AssetAuthoringTelemetry) => {
  const parts = measureModelParts(model.scene);
  return { parts, colliders: fitColliders(model, parts, telemetry) };
};

const fitColliders = (
  model: ColliderInput,
  partEntries: readonly MeasuredPart[],
  telemetry?: AssetAuthoringTelemetry,
): ModelColliderSet => {
  const physicalEntries = partEntries.filter((entry) => entry.node.kind !== 'plane');
  const colliderEntries = physicalEntries.length > 0 ? physicalEntries : partEntries;
  const colliderBoxes = colliderEntries.map((entry) => entry.box);
  const aabb = unionAabbs(colliderBoxes);
  const profile = normalizeColliderProfile(model.profile);
  const probes = [
    ...collectSeatCavityProbes(model.scene.nodes, UNIT_SCALE, telemetry),
    ...collectGeometricHollowProbes(colliderBoxes, aabb),
  ];
  const colliders: readonly ModelCollider[] =
    profile === 'creature'
      ? freeze([buildCapsuleFromAabb(aabb)])
      : freeze(
          mergeCompoundAabbs(
            colliderEntries,
            model.scene.nodes,
            animatedBoneSet(model.animations),
            probes,
          ).map(boxColliderFromAabb),
        );
  const hitzones = evaluateModelHitZones(
    model.hitzones,
    model.scene.nodes,
    partEntries,
    UNIT_SCALE,
  );
  return freeze({
    profile,
    aabb,
    colliders,
    ...(hitzones.length > 0 ? { hitzones } : {}),
  });
};
