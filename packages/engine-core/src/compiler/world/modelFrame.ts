import type { CompiledModel } from '../../model/compiled';
import { projectCardinalBasis, type Vec3 } from '../../model/identity';
import { buildParentChain, localCorners, restPoint } from '../../model/measurement/geometry';
import type { SceneNode } from '../../model/scene';
import { compiledModelToProjectDocument } from '../../project/create';
import { effectivelyVisibleSceneNodeIds } from '../../sceneVisibility';
import { contactBounds, type PlacementGeometry, type PlacementPart } from './placementShape';

type Basis = ReturnType<typeof projectCardinalBasis>;
const south = projectCardinalBasis('south');
const fixtureVector = (
  vector: ArrayLike<number>,
  offset: number,
  basis: Basis,
  yOffset: number,
): Vec3 => {
  const [across, acrossSign] = basis.right;
  const [depth, depthSign] = basis.forward;
  return [
    vector[offset + across]! * acrossSign * south.right[1],
    vector[offset + 1]! + yOffset,
    vector[offset + depth]! * depthSign * south.forward[1],
  ];
};

export const lightAnchorPoint = (model: CompiledModel, position: Vec3): Vec3 => {
  const [x, y, z] = fixtureVector(position, 0, projectCardinalBasis(model.forward), 0);
  const unit = model.textureDensity;
  return [x / unit, y / unit + modelFrame(model).localOffsetY, z / unit];
};

const primitivePart = (points: readonly Vec3[]): PlacementPart => {
  const range = (axis: number) => {
    const values = points.map((p) => p[axis]!);
    return [Math.min(...values), Math.max(...values)] as const;
  };
  const [left, right] = range(0),
    [bottom, top] = range(1),
    [back, front] = range(2);
  return {
    center: [(left + right) / 2, bottom, (back + front) / 2],
    footprint: [right - left, front - back],
    height: top - bottom,
  };
};

interface PartBox {
  readonly min: Vec3;
  readonly max: Vec3;
}

const SOCKET_JOIN_EPS = 1e-4;

const isLuminousNode = (node: SceneNode, textures: CompiledModel['textures']): boolean => {
  if (node.kind === 'cube' && (node.lightEmission ?? 0) > 0) return true;
  if (!('faces' in node)) return false;
  return Object.values(node.faces).some(
    (face) =>
      face.enabled &&
      face.textureId !== null &&
      textures[face.textureId]?.renderMode === 'emissive',
  );
};

const pointsBox = (points: readonly Vec3[]): PartBox => {
  const min: [number, number, number] = [Infinity, Infinity, Infinity];
  const max: [number, number, number] = [-Infinity, -Infinity, -Infinity];
  for (const p of points) {
    for (let a = 0; a < 3; a += 1) {
      if (p[a]! < min[a]!) min[a] = p[a]!;
      if (p[a]! > max[a]!) max[a] = p[a]!;
    }
  }
  return { min, max };
};

const boxesTouch = (a: PartBox, b: PartBox): boolean =>
  a.min[0] <= b.max[0] + SOCKET_JOIN_EPS &&
  b.min[0] <= a.max[0] + SOCKET_JOIN_EPS &&
  a.min[1] <= b.max[1] + SOCKET_JOIN_EPS &&
  b.min[1] <= a.max[1] + SOCKET_JOIN_EPS &&
  a.min[2] <= b.max[2] + SOCKET_JOIN_EPS &&
  b.min[2] <= a.max[2] + SOCKET_JOIN_EPS;

const clusterLightSockets = (boxes: readonly (PartBox & { id: string })[], yOffset: number) => {
  const visited = new Uint8Array(boxes.length);
  const sockets: { point: Vec3; parts: string[] }[] = [];
  for (let i = 0; i < boxes.length; i += 1) {
    if (visited[i]) continue;
    visited[i] = 1;
    const queue = [i];
    let minX = boxes[i]!.min[0];
    let minY = boxes[i]!.min[1];
    let minZ = boxes[i]!.min[2];
    let maxX = boxes[i]!.max[0];
    let maxY = boxes[i]!.max[1];
    let maxZ = boxes[i]!.max[2];
    for (let head = 0; head < queue.length; head += 1) {
      const cur = boxes[queue[head]!]!;
      for (let j = 0; j < boxes.length; j += 1) {
        if (visited[j] || !boxesTouch(cur, boxes[j]!)) continue;
        visited[j] = 1;
        queue.push(j);
        const next = boxes[j]!;
        minX = Math.min(minX, next.min[0]);
        minY = Math.min(minY, next.min[1]);
        minZ = Math.min(minZ, next.min[2]);
        maxX = Math.max(maxX, next.max[0]);
        maxY = Math.max(maxY, next.max[1]);
        maxZ = Math.max(maxZ, next.max[2]);
      }
    }
    sockets.push({
      parts: queue.map((i) => boxes[i]!.id).sort(),
      point: [(minX + maxX) / 2, (minY + maxY) / 2 + yOffset, (minZ + maxZ) / 2],
    });
  }
  return sockets.sort(({ point: a }, { point: b }) => a[0] - b[0] || a[1] - b[1] || a[2] - b[2]);
};

const modelParts = (model: CompiledModel) => {
  const doc = compiledModelToProjectDocument(model);
  const visible = effectivelyVisibleSceneNodeIds(doc);
  const basis = projectCardinalBasis(model.forward);
  const parts: PlacementPart[] = [];
  const luminous: (PartBox & { id: string })[] = [];
  for (const node of Object.values(doc.scene.nodes)) {
    if (!visible.has(node.id)) continue;
    const corners = localCorners(node);
    if (!corners.length) continue;
    const parents = buildParentChain(doc.scene.nodes, node, node.id);
    if (!parents.ok) throw new Error('Invalid fixture hierarchy at ' + node.id);
    const points = corners.map((corner) => {
      const [x, y, z] = fixtureVector(restPoint(corner, parents.chain), 0, basis, 0);
      const unit = model.textureDensity;
      return [x / unit, y / unit, z / unit] as const;
    });
    const part = primitivePart(points);
    if (Math.min(part.height, ...part.footprint) > 0) {
      parts.push(part);
      if (isLuminousNode(node, model.textures))
        luminous.push({ ...pointsBox(points), id: node.id });
    }
  }
  return { parts, luminous };
};

interface Frame {
  readonly geometry: PlacementGeometry;
  readonly bounds: PlacementPart;
  readonly localOffsetY: number;
  readonly mountOffsetY: number;
  readonly lightParts: readonly (readonly string[])[];
  readonly lightSockets: readonly Vec3[];
}
const cache = new WeakMap<CompiledModel, Map<number | undefined, Frame>>();
/** One local frame for collision, support and both mesh paths. No scene node is changed. */
export const modelFrame = (model: CompiledModel, mountTop?: number): Frame => {
  const frames = cache.get(model) ?? new Map<number | undefined, Frame>();
  const hit = frames.get(mountTop);
  if (hit) return hit;
  const { parts: raw, luminous } = modelParts(model);
  if (!raw.length) throw new Error('Fixture has no solid geometry');
  const bottom = Math.min(...raw.map((p) => p.center[1]));
  const top = Math.max(...raw.map((p) => p.center[1] + p.height));
  const mountOffsetY = mountTop === undefined ? 0 : mountTop - (top - bottom);
  const parts = raw.map(({ center: [x, y, z], ...p }) => ({
    ...p,
    center: [x, y - bottom + mountOffsetY, z] as const,
  }));
  const geometry = contactBounds(parts, mountOffsetY, top - bottom + mountOffsetY);
  const bounds = primitivePart(
    parts.flatMap(({ center: [x, y, z], footprint: [w, d], height }): Vec3[] => [
      [x - w / 2, y, z - d / 2],
      [x + w / 2, y + height, z + d / 2],
    ]),
  );
  const sockets = clusterLightSockets(luminous, -bottom + mountOffsetY);
  const frame = {
    geometry,
    bounds,
    localOffsetY: -bottom,
    mountOffsetY,
    lightSockets: sockets.map((s) => s.point),
    lightParts: sockets.map((s) => s.parts),
  };
  frames.set(mountTop, frame);
  cache.set(model, frames);
  return frame;
};
