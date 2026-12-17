import type { CompiledModel } from '../../model/compiled';
import { projectCardinalBasis, type Vec3 } from '../../model/identity';
import { buildParentChain, localCorners, restPoint } from '../../model/measurement/geometry';
import { compiledModelToProjectDocument } from '../../project/create';
import { effectivelyVisibleSceneNodeIds } from '../../sceneVisibility';
import { contactBounds, type PlacementGeometry, type PlacementPart } from './placementShape';

type Basis = ReturnType<typeof projectCardinalBasis>;
const south = projectCardinalBasis('south');
export const fixtureVector = (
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

const modelParts = (model: CompiledModel) => {
  const doc = compiledModelToProjectDocument(model);
  const visible = effectivelyVisibleSceneNodeIds(doc);
  const basis = projectCardinalBasis(model.forward);
  const parts: PlacementPart[] = [];
  for (const node of Object.values(doc.scene.nodes)) {
    if (!visible.has(node.id)) continue;
    const corners = localCorners(node);
    if (!corners.length) continue;
    const parents = buildParentChain(doc.scene.nodes, node, node.id);
    if (!parents.ok) throw new Error('Invalid fixture hierarchy at ' + node.id);
    const part = primitivePart(
      corners.map((corner) => {
        const [x, y, z] = fixtureVector(restPoint(corner, parents.chain), 0, basis, 0);
        const unit = model.textureDensity;
        return [x / unit, y / unit, z / unit];
      }),
    );
    if (Math.min(part.height, ...part.footprint) > 0) parts.push(part);
  }
  return parts;
};

interface Frame {
  readonly geometry: PlacementGeometry;
  readonly bounds: PlacementPart;
  readonly localOffsetY: number;
  readonly mountOffsetY: number;
}
const cache = new WeakMap<CompiledModel, Map<number | undefined, Frame>>();
/** One local frame for collision, support and both mesh paths. No scene node is changed. */
export const modelFrame = (model: CompiledModel, mountTop?: number): Frame => {
  const frames = cache.get(model) ?? new Map<number | undefined, Frame>();
  const hit = frames.get(mountTop);
  if (hit) return hit;
  const raw = modelParts(model);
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
  const frame = { geometry, bounds, localOffsetY: -bottom, mountOffsetY };
  frames.set(mountTop, frame);
  cache.set(model, frames);
  return frame;
};
