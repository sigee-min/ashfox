import { freeze } from '../immutable';
import { add3, scale3, sub3 } from '../math/vec3';
import { effectivelyVisibleGraphNodeIds } from '../sceneVisibility';
import { compareText } from '@ashfox/internal-contracts';
import type { GameSolid, GameSpace } from '../../../library/sdk/spec/gameNested';
import type { CompiledModel } from './compiled';
import { buildHitZoneGeometry, type CompiledHitZone, type ModelHitZone } from './hitzone';
import type { Vec3 } from './identity';
import { localCorners, restPoint } from './measurement/geometry';
import {
  cubeGeometryPivot,
  cubeUnrotatedBounds,
  nodeOrigin,
  type SceneGraph,
  type SceneNode,
} from './scene';
import type { AssetAuthoringTelemetry } from './telemetry';

export interface ModelAabb {
  readonly min: Vec3;
  readonly max: Vec3;
}

export type ModelCollider = GameSolid;
export interface ModelColliderSet {
  readonly profile: 'creature' | 'prop' | 'block';
  readonly aabb: ModelAabb;
  readonly colliders: readonly ModelCollider[];
  readonly spaces?: readonly GameSpace[];
  readonly hitzones?: readonly ModelHitZone[];
}

export const MODEL_UNIT_METERS = 1 / 16;
export interface MeasuredPart {
  readonly node: SceneNode;
  readonly box: ModelAabb;
  readonly vertices: readonly Vec3[];
  readonly local: readonly Vec3[];
  readonly proxies?: readonly { local: readonly Vec3[]; box: ModelAabb }[];
}

export const partBounds = (points: readonly Vec3[]): ModelAabb => {
  const min: [number, number, number] = [Infinity, Infinity, Infinity],
    max: [number, number, number] = [-Infinity, -Infinity, -Infinity];
  for (const p of points)
    for (const a of [0, 1, 2] as const) {
      min[a] = Math.min(min[a], p[a]);
      max[a] = Math.max(max[a], p[a]);
    }
  return points.length ? { min, max } : { min: [0, 0, 0], max: [0, 0, 0] };
};
const proxyCorners = (node: SceneNode, point: (p: Vec3) => Vec3) => {
  if (!node.collision || node.kind === 'bone' || node.kind === 'locator') return;
  const origin =
    node.kind === 'cube'
      ? cubeUnrotatedBounds(node).from
      : node.kind === 'cylinder'
        ? node.origin
        : node.kind === 'plane'
          ? ([0, 0, 0] as const)
          : node.bounds.from;
  const offset = sub3(
    origin,
    node.kind === 'cube' ? cubeGeometryPivot(node) : node.transform.pivot,
  );
  return node.collision.map(({ from, to }) => {
    const points: Vec3[] = [];
    for (const x of [from[0], to[0]])
      for (const y of [from[1], to[1]])
        for (const z of [from[2], to[2]]) {
          const p = add3(offset, [x, y, z]);
          if (node.kind !== 'plane') points.push(point(p));
          else {
            const { uAxis, vAxis, normal } = node.basis;
            points.push(
              point(add3(add3(scale3(uAxis, p[0]), scale3(vAxis, p[1])), scale3(normal, p[2]))),
            );
          }
        }
    return points;
  });
};

const measurePart = (
  node: SceneNode,
  nodes: Readonly<Record<string, SceneNode>>,
  unitScale: number,
): MeasuredPart | null => {
  const verts = localCorners(node);
  if (!verts.length) return null;
  const chain: SceneNode[] = [];
  for (let owner = node.parentId; owner && chain.length < 128;) {
    const parent = nodes[owner];
    if (!parent) break;
    chain.push(parent);
    owner = parent.parentId;
  }
  const origin: Vec3 = chain[0] ? nodeOrigin(chain[0]) : [0, 0, 0];
  const point = (v: Vec3) => sub3(restPoint(v, [node]), origin);
  const local = verts.map(point);
  const world = (v: Vec3) => scale3(restPoint(v, chain), unitScale);
  const proxies = proxyCorners(node, point)?.map((local) => ({
    local,
    box: partBounds(local.map(world)),
  }));
  const vertices = local.map(world);
  return { node, vertices, local, proxies, box: partBounds(vertices) };
};

type Box = Extract<ModelCollider, { shape: 'box' }>;
const axes = [0, 1, 2] as const;

// Only join intersecting intervals with identical cross sections on the same bone.
const mergeRows = (boxes: readonly Box[], axis: 0 | 1 | 2): Box[] => {
  const rows = new Map<string, Box[]>();
  for (const b of boxes) {
    const key = JSON.stringify([
      b.bone,
      ...axes.filter((i) => i !== axis).flatMap((i) => [b.min[i], b.max[i]]),
    ]);
    const row = rows.get(key);
    if (row) row.push(b);
    else rows.set(key, [b]);
  }
  const result: Box[] = [];
  for (const row of rows.values()) {
    row.sort((a, b) => a.min[axis] - b.min[axis]);
    let last = row[0]!;
    for (const next of row.slice(1)) {
      if (next.min[axis] > last.max[axis]) {
        result.push(last);
        last = next;
      } else if (next.max[axis] > last.max[axis]) last = { ...last, max: next.max };
    }
    result.push(last);
  }
  return result;
};

const physicalParts = (part: MeasuredPart) =>
  part.proxies ?? (part.node.kind === 'plane' ? [] : [part]);

const solids = (parts: readonly MeasuredPart[]): ModelCollider[] => {
  let boxes: Box[] = [];
  const hulls: ModelCollider[] = [];
  for (const part of parts) {
    const { node, proxies } = part;
    for (const { local } of physicalParts(part)) {
      const bone = node.parentId ?? node.id;
      const vertices = local.map((v) => scale3(v, MODEL_UNIT_METERS));
      const bounds = partBounds(vertices);
      if (
        (proxies || node.kind === 'cube') &&
        vertices.every((v) => axes.every((i) => v[i] === bounds.min[i] || v[i] === bounds.max[i]))
      )
        boxes.push({ shape: 'box', bone, ...bounds });
      else hulls.push({ shape: 'convex', bone, vertices });
    }
  }
  let count;
  do {
    count = boxes.length;
    for (const axis of axes) boxes = mergeRows(boxes, axis);
  } while (boxes.length < count);
  return [...boxes, ...hulls];
};

export const visibleModelParts = (scene: SceneGraph) => {
  const visible = effectivelyVisibleGraphNodeIds(scene);
  return Object.values(scene.nodes).filter(
    (node) => node.kind !== 'bone' && node.kind !== 'locator' && visible.has(node.id),
  );
};

export const measureModelParts = (scene: SceneGraph): readonly MeasuredPart[] => {
  const partEntries: MeasuredPart[] = [];
  for (const node of visibleModelParts(scene).sort((a, b) => compareText(a.id, b.id))) {
    const part = measurePart(node, scene.nodes, MODEL_UNIT_METERS);
    if (part) partEntries.push(part);
  }
  return partEntries;
};

export const computeModelColliders = (
  model: ColliderInput,
  telemetry?: AssetAuthoringTelemetry,
): ModelColliderSet => measureModelPhysics(model, telemetry).colliders;

type ColliderInput = Readonly<{
  scene: SceneGraph;
  profile?: CompiledModel['profile'];
  hitzones?: readonly CompiledHitZone[];
}>;

export const measureModelPhysics = (model: ColliderInput, telemetry?: AssetAuthoringTelemetry) => {
  const parts = measureModelParts(model.scene);
  const collisionBoxes = parts.some((p) => p.proxies)
    ? parts.flatMap((p) => physicalParts(p).map((s) => s.box))
    : undefined;
  return { parts, collisionBoxes, colliders: fitColliders(model, parts, telemetry?.spaces) };
};

export const contributesToHitZone = (node: SceneNode) => node.collision?.length !== 0;

const fitHitZones = (model: ColliderInput, parts: readonly MeasuredPart[]) => {
  if (!model.hitzones?.length) return [];
  const points = new Map<string, Vec3[]>();
  for (const { node, box } of parts) {
    if (!node.parentId || !contributesToHitZone(node)) continue;
    const row = points.get(node.parentId);
    if (row) row.push(box.min, box.max);
    else points.set(node.parentId, [box.min, box.max]);
  }
  return model.hitzones.map((zone) =>
    buildHitZoneGeometry(
      zone,
      partBounds(points.get(zone.bone)!),
      model.scene.nodes[zone.bone]!,
      MODEL_UNIT_METERS,
    ),
  );
};

const fitColliders = (
  model: ColliderInput,
  partEntries: readonly MeasuredPart[],
  spaces: readonly GameSpace[] = [],
): ModelColliderSet => {
  const colliders = solids(partEntries);
  const aabb = partBounds(partEntries.flatMap((p) => p.vertices));
  const profile = model.profile ?? 'prop';
  const hitzones = fitHitZones(model, partEntries);
  return freeze({
    profile,
    aabb,
    colliders,
    ...(spaces.length ? { spaces } : {}),
    ...(hitzones.length > 0 ? { hitzones } : {}),
  });
};
