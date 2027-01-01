import { type FaceColor, type FaceSource, resolveLod2FaceColor } from './lodMat';
import * as model from '../../../../model';
import type { LodChart, ModelLod2Mesh } from './modelLodShell';
import { type Mat4, transformPointMat4 } from '../../../../math/affine';
import type { GltfGeometryOptions } from '../mesh/binary';
import { faceTexelToLocal } from '../../../../model/faceTexel';
import { partBounds, type ModelAabb } from '../../../../model/collider';
import type { GltfPrimitiveData } from '../contract';
import { primitiveDataForGltfNode, transformPrimitiveByWorldMat4 } from '../mesh/transform';
import { cross3, sub3, dot3, length3 } from '../../../../math/vec3';
import { CUBE_FACE_FRAMES } from '../../../../model/scene';
import type { Patches, Patch, Region, LodPartNode, Detail } from './lodRig';
import { axes } from './lodRegions';

interface SurfaceSample extends Pick<FaceColor, 'paint'> {
  rgb: model.Vec3;
  emits: boolean;
  chart?: Omit<LodChart, 'start'>;
}
export interface Lod2Ctx {
  doc: model.ProjectDocument;
  worlds: ReadonlyMap<string, Mat4>;
  opts: GltfGeometryOptions;
  rasters: Map<string, FaceSource | null>;
  colorsCache: Map<string, FaceColor>;
  positions: number[];
  normals: number[];
  colors: number[];
  charts: LodChart[];
  patches: Patches;
  emission: number[];
  paint: FaceColor['paint'][];
  surfaces: Map<string, ReturnType<typeof lod2PartPrims>>;
  indices: number[];
  missing?: string;
}
const paintedFace = (
  doc: model.ProjectDocument,
  patches: Patch[] | undefined,
  tid: string | null,
  uv: readonly number[],
) => {
  if (!tid || !patches) return [];
  const { width, height } = doc.textures[tid]!;
  return patches.filter(
    ({ texture, rect }) =>
      texture === tid &&
      rect[0] * width >= Math.min(uv[0]!, uv[2]!) &&
      rect[2] * width <= Math.max(uv[0]!, uv[2]!) &&
      rect[1] * height >= Math.min(uv[1]!, uv[3]!) &&
      rect[3] * height <= Math.max(uv[1]!, uv[3]!),
  );
};
export const paintedWalls = (doc: model.ProjectDocument, p: Region, patches: Patches) => {
  const { node } = p;
  if (!patches.has(node.id) || node.kind === 'plane') return [];
  return model.CUBE_FACE_DIRECTIONS.flatMap((face) => {
    const { textureId, uv } = node.faces[face];
    if (!textureId || !uv) return [];
    const { width, height } = doc.textures[textureId]!;
    const point = (u: number, v: number) =>
      faceTexelToLocal(
        face,
        p.min,
        p.max,
        (u * width - uv[0]) / (uv[2] - uv[0]),
        (v * height - uv[1]) / (uv[3] - uv[1]),
      );
    return paintedFace(doc, patches.get(node.id), textureId, uv).map(({ rect }) => ({
      face,
      ...partBounds([point(rect[0], rect[1]), point(rect[2], rect[3])]),
    }));
  });
};
export const faceColor = (
  ctx: Pick<Lod2Ctx, 'doc' | 'patches' | 'rasters' | 'colorsCache'>,
  tid: string | null,
  uv?: readonly [number, number, number, number],
  id?: string,
  uvs?: ArrayLike<number>,
): SurfaceSample => ({
  ...resolveLod2FaceColor(ctx.doc, ctx.rasters, ctx.colorsCache, tid, uv),
  chart:
    ctx.patches.size && id && tid && uv && uvs?.length === 8
      ? {
          texture: tid,
          uvs: Array.from(uvs),
          painted: paintedFace(ctx.doc, ctx.patches.get(id), tid, uv).length > 0,
        }
      : undefined,
  emits: !!tid && ctx.doc.textures[tid]?.renderMode === 'emissive',
});
const lod2PartPrims = (
  ctx: Lod2Ctx,
  node: LodPartNode,
): { prims: GltfPrimitiveData[]; rgbs: SurfaceSample[] } => {
  const prims = primitiveDataForGltfNode(ctx.doc, node, ctx.opts);
  if (node.kind === 'plane') {
    const dirs = (['front', 'back'] as const).filter(
      (d) => (d === 'front' || node.sidedness === 'double') && node.faces[d].enabled,
    );
    return {
      prims,
      rgbs: dirs.map((d, i) =>
        faceColor(ctx, node.faces[d].textureId, node.faces[d].uv, node.id, prims[i]?.uvs),
      ),
    };
  }
  const dirs: readonly model.CubeFaceDirection[] =
    node.kind === 'cube'
      ? model.CUBE_FACE_DIRECTIONS.filter(
          (d) => node.faces[d].enabled && !ctx.opts.cubeFaceOcclusion?.get(node.id)?.has(d),
        )
      : model
          .buildPrimitivePolygons(node)
          .filter((p) => node.faces[p.direction].enabled && p.vertices.length >= 3)
          .map((p) => p.direction);
  return {
    prims,
    rgbs: dirs.map((d, i) =>
      faceColor(ctx, node.faces[d].textureId, node.faces[d].uv, node.id, prims[i]?.uvs),
    ),
  };
};
const appendSurface = (ctx: Lod2Ctx, { rgb, emits, paint }: SurfaceSample) => {
  ctx.colors.push(...rgb);
  ctx.paint.push(paint);
  if (emits) ctx.emission.push(ctx.colors.length / 3 - 1);
};
const appendLod2Prims = (ctx: Lod2Ctx, node: LodPartNode, world: Mat4): void => {
  const { prims, rgbs } = lod2PartPrims(ctx, node);
  for (let pIdx = 0; pIdx < prims.length; pIdx += 1) {
    const prim = transformPrimitiveByWorldMat4(prims[pIdx]!, world, null);
    const rgb = rgbs[pIdx]!;
    const base = ctx.positions.length / 3;
    for (let i = 0; i < prim.positions.length; i += 3) {
      ctx.positions.push(prim.positions[i]!, prim.positions[i + 1]!, prim.positions[i + 2]!);
      ctx.normals.push(prim.normals[i]!, prim.normals[i + 1]!, prim.normals[i + 2]!);
      appendSurface(ctx, rgb);
    }
    for (let i = 0; i < prim.indices.length; i += 1) ctx.indices.push(base + prim.indices[i]!);
  }
};
// Weight real chart colours by area in this piece to keep small insets local.
const regionColor = (ctx: Lod2Ctx, parts: Detail[], wall?: Wall): SurfaceSample => {
  const votes = new Map<string, { sample: SurfaceSample; weight: number }>();
  for (const part of parts) {
    const { node } = part;
    const world = ctx.worlds.get(node.id)!;
    const data = ctx.surfaces.get(node.id) ?? lod2PartPrims(ctx, node);
    ctx.surfaces.set(node.id, data);
    const scale = wall ? wallOverlap(wall, part) : 1;
    if (!scale) continue;
    for (const [index, prim] of data.prims.entries()) {
      const weight = scale * surfaceArea(prim, world, wall?.face);
      if (!weight) continue;
      const sample = data.rgbs[index]!;
      if (wall && sample.chart?.painted) return sample;
      const key = `${sample.rgb.join()}/${sample.emits}/${sample.paint?.channel}/${sample.paint?.tone}`;
      const vote = votes.get(key) ?? { sample, weight: 0 };
      vote.weight += weight;
      votes.set(key, vote);
    }
  }
  const best = [...votes.values()].sort((a, b) => b.weight - a.weight)[0];
  if (!best && wall) return regionColor(ctx, parts);
  return best?.sample ?? faceColor(ctx, null);
};
export const wallOverlap = (wall: Wall, part: ModelAabb) => {
  let scale = 1;
  for (const axis of axes) {
    if (axis === wallAxis(wall.face)) continue;
    const size = part.max[axis] - part.min[axis];
    const span =
      Math.min(part.max[axis], wall.max[axis]) - Math.max(part.min[axis], wall.min[axis]);
    if (size > 0) scale *= Math.max(0, span) / size;
  }
  return scale;
};
export const surfaceArea = (
  prim: GltfPrimitiveData,
  world: Mat4,
  face?: model.CubeFaceDirection,
) => {
  const vertex = (i: number) => {
    const j = 3 * prim.indices[i]!;
    return transformPointMat4(world, [
      prim.positions[j]!,
      prim.positions[j + 1]!,
      prim.positions[j + 2]!,
    ]);
  };
  let weight = 0;
  for (let i = 0; i < prim.indices.length; i += 3) {
    const a = vertex(i);
    const normal = cross3(sub3(vertex(i + 1), a), sub3(vertex(i + 2), a));
    weight += face ? Math.max(0, dot3(normal, CUBE_FACE_FRAMES[face].normal)) : length3(normal);
  }
  return weight;
};
const appendWall = (ctx: Lod2Ctx, box: Wall, color: SurfaceSample) => {
  const { face } = box;
  const start = ctx.positions.length / 3;
  if (color.chart) ctx.charts.push({ ...color.chart, start });
  for (const v of model.cubeFaceCorners(face, box.min, box.max)) {
    ctx.positions.push(...v);
    ctx.normals.push(...CUBE_FACE_FRAMES[face].normal);
    appendSurface(ctx, color);
  }
  ctx.indices.push(start, start + 1, start + 2, start, start + 2, start + 3);
};

export type Wall = ModelAabb & { face: model.CubeFaceDirection; binding?: WallEdge };
export const wallAxis = (face: model.CubeFaceDirection) =>
  axes.find((i) => CUBE_FACE_FRAMES[face].normal[i])!;
export const wallPlane = (wall: Wall, axis: number) =>
  CUBE_FACE_FRAMES[wall.face].normal[axis]! > 0 ? wall.max[axis]! : wall.min[axis]!;
type WallEdge = { id: string; axis: number; edge: number };
export const wallJoint = (driver: string, v: readonly number[], end?: WallEdge, offset = 0) =>
  end && v[offset + end.axis] === end.edge ? end.id : driver;
const bindFarVertices = (
  ctx: Lod2Ctx,
  skin: NonNullable<ModelLod2Mesh['skin']>,
  driver: string,
  end?: WallEdge,
) => {
  const joint = (id: string) => {
    const index = skin.jointIds.indexOf(id);
    return index < 0 ? skin.jointIds.push(id) - 1 : index;
  };
  const index = joint(driver);
  while (skin.joints.length < ctx.positions.length / 3) {
    skin.joints.push(
      end ? joint(wallJoint(driver, ctx.positions, end, skin.joints.length * 3)) : index,
    );
  }
};
// Each rectangle left by a neighbouring footprint is two indexed triangles.
export const subtractFace = (face: ModelAabb, other: ModelAabb, axis: number) => {
  const sides = axes.filter((i) => i !== axis);
  if (sides.some((i) => other.min[i] >= face.max[i] || other.max[i] <= face.min[i])) return [face];
  const pieces: ModelAabb[] = [];
  const min: [number, number, number] = [...face.min],
    max: [number, number, number] = [...face.max];
  for (const i of sides) {
    if (min[i] < other.min[i]) {
      const edge: [number, number, number] = [...max];
      edge[i] = other.min[i];
      pieces.push({ min: [...min], max: edge });
      min[i] = edge[i];
    }
    if (max[i] > other.max[i]) {
      const edge: [number, number, number] = [...min];
      edge[i] = other.max[i];
      pieces.push({ min: edge, max: [...max] });
      max[i] = edge[i];
    }
  }
  return pieces;
};

export interface FarGroup {
  parts: Detail[];
  binding?: string;
  walls?: Wall[];
}
export const appendFar = (ctx: Lod2Ctx, groups: FarGroup[], budget: number) => {
  const skin: NonNullable<ModelLod2Mesh['skin']> = { jointIds: [], joints: [] };
  for (const { parts, binding, walls } of groups) {
    const { node } = parts[0]!;
    if (walls) {
      for (const wall of walls) {
        appendWall(ctx, wall, regionColor(ctx, parts, wall));
        if (binding) bindFarVertices(ctx, skin, binding, wall.binding);
      }
    } else {
      appendLod2Prims(ctx, node, ctx.worlds.get(node.id)!);
      if (binding) bindFarVertices(ctx, skin, binding);
    }
    if (ctx.indices.length / 3 > budget) ctx.missing ??= node.id;
  }
  return skin.joints.length ? skin : undefined;
};
