import type { GltfMaterial, GltfMesh, GltfPrimitive } from '../contract';
import {
  computeCanonicalWaterBounds,
  computePositionsBounds,
  normalizePositionsWithBounds,
  type GltfBinaryWriter,
  type PositionBounds,
} from '../mesh/binary';
import {
  compileQuantizedGltfPrimitive,
  faceEdgeStream,
  faceStStream,
  lightBakeStream,
} from '../mesh/primitive';
import type { TerrainMeshBuffers } from './worldBuffer';
import { type WorldWindowTone } from './worldChunk';
import { TERRAIN_UV_UNIT_SCALE } from './terrainMaterial';
import { compileFloraPrimitive } from './worldFlora';
import { compileLeafBlocksPrimitive } from './worldLeafBlocks';
import type { VoxelRegionMesh } from './worldMesh';
import {
  compileWaterBodyPrimitives,
  type WaterBodyMaterialIndices,
  type WaterBodySlice,
} from './worldWaterLook';
import { MODERN_WINDOW_TONES } from './worldWindowLod';

export const hasValidUv1 = (buf: TerrainMeshBuffers): boolean =>
  Boolean(buf.uv1 && buf.uv1.length > 0 && buf.uv1.length === (buf.positions.length / 3) * 2);

/** A unit scalar stream is emitted only when it covers every vertex and some vertex is below 1. */
const hasAttenuatedStream = (
  buf: TerrainMeshBuffers,
  stream: readonly number[] | undefined,
): stream is readonly number[] =>
  Boolean(stream && stream.length === buf.positions.length / 3 && stream.some((v) => v < 0.999));

const compileTerrainBufferPrimitive = (
  writer: GltfBinaryWriter,
  buf: TerrainMeshBuffers,
  terrainMatIdx: number,
  includeUv1: boolean,
  bounds: PositionBounds,
): GltfPrimitive => {
  const hasSubSky = hasAttenuatedStream(buf, buf.skyAccess);
  const hasShelter = hasAttenuatedStream(buf, buf.skyExposure);
  const scaledUvs = buf.uvs.map((v) => Math.round(v * TERRAIN_UV_UNIT_SCALE));
  const vertexCount = buf.positions.length / 3;
  return compileQuantizedGltfPrimitive(
    writer,
    buf.positions,
    buf.normals,
    scaledUvs,
    buf.indices,
    bounds,
    (transform) => {
      if (transform) throw new Error('Chunk terrain UVs exceed the fixed-point encoding range');
      return terrainMatIdx;
    },
    undefined,
    () => false,
    includeUv1 ? buf.uv1 : undefined,
    hasSubSky ? buf.skyAccess : undefined,
    hasShelter ? buf.skyExposure : undefined,
    lightBakeStream(buf.lightBake, vertexCount),
    undefined,
    faceEdgeStream(buf.faceEdge, vertexCount),
    faceStStream(buf.faceSt, vertexCount),
  );
};

const buildChunkTerrainPrims = (
  writer: GltfBinaryWriter,
  reg: VoxelRegionMesh,
  terrainMatIdx: number,
  includeUv1: boolean,
  bounds: ReturnType<typeof computePositionsBounds>,
) => [compileTerrainBufferPrimitive(writer, reg.terrain, terrainMatIdx, includeUv1, bounds)];

export interface ChunkLodMeshes {
  readonly tier: 0 | 1 | 2;
  readonly terrain: number;
  readonly windows: number;
  readonly water: number;
  readonly waterBounds?: PositionBounds;
  readonly flora: number;
  readonly treeWood: number;
  readonly woodBounds?: PositionBounds;
  readonly leaves: number;
  readonly leafBounds?: PositionBounds;
  readonly bounds: PositionBounds;
}

/**
 * Quantization bounds for crown leaf cluster cards. When every leaf vertex already lies inside the
 * parent LOD node's bounds, shares them directly (zero extra node transform); otherwise wraps the
 * leaves in a box whose half-extents stay strictly proportional to the parent LOD scale so the
 * composed world normal matrix stays unchanged while voxel terrain keeps its exact chunk grid.
 */
const computeLeafBounds = (
  positions: readonly number[],
  parent: PositionBounds,
): PositionBounds | undefined => {
  const raw = computePositionsBounds([positions]);
  const fitsParent = ([0, 1, 2] as const).every(
    (axis) =>
      Math.abs(raw.center[axis] - parent.center[axis]) + raw.halfExtent[axis] <=
      parent.halfExtent[axis],
  );
  if (fitsParent) return undefined;
  const k = Math.max(
    raw.halfExtent[0] / parent.halfExtent[0],
    raw.halfExtent[1] / parent.halfExtent[1],
    raw.halfExtent[2] / parent.halfExtent[2],
  );
  return {
    center: raw.center,
    halfExtent: [parent.halfExtent[0] * k, parent.halfExtent[1] * k, parent.halfExtent[2] * k],
  };
};

const pushWaterMesh = (
  writer: GltfBinaryWriter,
  meshes: GltfMesh[],
  name: string,
  waterSlices: readonly WaterBodySlice[],
  waterBodyMats: ReadonlyMap<number, WaterBodyMaterialIndices>,
  materials: GltfMaterial[],
  matCache: Map<string, number>,
): { readonly water: number; readonly waterBounds?: PositionBounds } => {
  if (waterSlices.length === 0 || waterBodyMats.size === 0) return { water: -1 };
  const waterBounds = computeCanonicalWaterBounds(waterSlices.map((s) => s.buf.positions));
  const prims = compileWaterBodyPrimitives(
    writer,
    waterSlices,
    waterBodyMats,
    waterBounds,
    materials,
    matCache,
  );
  if (prims.length === 0) return { water: -1 };
  return {
    water:
      meshes.push({
        name: `${name}_water`,
        primitives: prims,
        extras: { ashfoxRole: 'water', ashfoxCastShadow: false },
      }) - 1,
    waterBounds,
  };
};

const pushFloraMesh = (
  writer: GltfBinaryWriter,
  meshes: GltfMesh[],
  name: string,
  reg: VoxelRegionMesh,
  bounds: PositionBounds,
  floraMatIdx: number,
): number => {
  if (!reg.flora || floraMatIdx < 0) return -1;
  return (
    meshes.push({
      name: `${name}_flora`,
      primitives: [
        compileFloraPrimitive(
          writer,
          { ...reg.flora, positions: normalizePositionsWithBounds(reg.flora.positions, bounds) },
          floraMatIdx,
        ),
      ],
      extras: { ashfoxRole: 'flora_ground', ashfoxCastShadow: false },
    }) - 1
  );
};

const pushTreeWoodMesh = (
  writer: GltfBinaryWriter,
  meshes: GltfMesh[],
  name: string,
  tier: 0 | 1 | 2,
  reg: VoxelRegionMesh,
  bounds: PositionBounds,
): { readonly treeWood: number; readonly woodBounds?: PositionBounds } => {
  if (!reg.treeWood || reg.treeWood.indices.length === 0) return { treeWood: -1 };
  const woodBounds = computeLeafBounds(reg.treeWood.positions, bounds);
  const treeWood =
    meshes.push({
      name: `${name}_wood`,
      primitives: [
        compileTerrainBufferPrimitive(
          writer,
          reg.treeWood,
          0,
          hasValidUv1(reg.treeWood),
          woodBounds ?? bounds,
        ),
      ],
      extras: { ashfoxRole: 'terrain', ashfoxCastShadow: tier < 2 },
    }) - 1;
  return { treeWood, ...(woodBounds ? { woodBounds } : {}) };
};

const pushLeavesMesh = (
  writer: GltfBinaryWriter,
  meshes: GltfMesh[],
  name: string,
  tier: 0 | 1 | 2,
  reg: VoxelRegionMesh,
  bounds: PositionBounds,
  leafMatIdx: number,
): { readonly leaves: number; readonly leafBounds?: PositionBounds } => {
  if (!reg.leaves || leafMatIdx < 0) return { leaves: -1 };
  const leafBounds = computeLeafBounds(reg.leaves.positions, bounds);
  const leaves =
    meshes.push({
      name: `${name}_leaves`,
      primitives: [
        compileLeafBlocksPrimitive(writer, reg.leaves, leafBounds ?? bounds, leafMatIdx),
      ],
      extras: { ashfoxRole: 'leaf_shell', ashfoxCastShadow: tier < 2 },
    }) - 1;
  return { leaves, ...(leafBounds ? { leafBounds } : {}) };
};

const pushChunkAuxMeshes = (
  writer: GltfBinaryWriter,
  meshes: GltfMesh[],
  name: string,
  tier: 0 | 1 | 2,
  reg: VoxelRegionMesh,
  bounds: PositionBounds,
  waterSlices: readonly WaterBodySlice[],
  waterBodyMats: ReadonlyMap<number, WaterBodyMaterialIndices>,
  materials: GltfMaterial[],
  matCache: Map<string, number>,
  floraMatIdx: number,
  leafMatIdx: number,
): {
  readonly water: number;
  readonly waterBounds?: PositionBounds;
  readonly flora: number;
  readonly treeWood: number;
  readonly woodBounds?: PositionBounds;
  readonly leaves: number;
  readonly leafBounds?: PositionBounds;
} => ({
  ...pushWaterMesh(writer, meshes, name, waterSlices, waterBodyMats, materials, matCache),
  flora: pushFloraMesh(writer, meshes, name, reg, bounds, floraMatIdx),
  ...pushTreeWoodMesh(writer, meshes, name, tier, reg, bounds),
  ...pushLeavesMesh(writer, meshes, name, tier, reg, bounds, leafMatIdx),
});

export type WindowToneMaterialIndices = Readonly<Partial<Record<WorldWindowTone, number>>>;

const pushChunkWindowMesh = (
  writer: GltfBinaryWriter,
  meshes: GltfMesh[],
  name: string,
  reg: VoxelRegionMesh,
  bounds: ReturnType<typeof computePositionsBounds>,
  windowMatIdx: number,
  toneMats?: WindowToneMaterialIndices,
): number => {
  const prims: GltfPrimitive[] = [];
  if (windowMatIdx >= 0 && reg.windows.indices.length > 0) {
    prims.push(
      compileQuantizedGltfPrimitive(
        writer,
        reg.windows.positions,
        reg.windows.normals,
        undefined,
        reg.windows.indices,
        bounds,
        () => windowMatIdx,
      ),
    );
  }
  if (reg.windowTones && toneMats) {
    for (const tone of MODERN_WINDOW_TONES) {
      const buf = reg.windowTones[tone];
      const matIdx = toneMats[tone];
      if (!buf || !buf.indices.length || matIdx === undefined || matIdx < 0) continue;
      prims.push(
        compileQuantizedGltfPrimitive(
          writer,
          buf.positions,
          buf.normals,
          undefined,
          buf.indices,
          bounds,
          () => matIdx,
        ),
      );
    }
  }
  return prims.length === 0 ? -1 : meshes.push({ name: `${name}_windows`, primitives: prims }) - 1;
};

export const pushChunkLodMesh = (
  writer: GltfBinaryWriter,
  meshes: GltfMesh[],
  name: string,
  tier: 0 | 1 | 2,
  reg: VoxelRegionMesh,
  windowMatIdx: number,
  includeUv1: boolean,
  waterSlices: readonly WaterBodySlice[],
  waterBodyMats: ReadonlyMap<number, WaterBodyMaterialIndices>,
  materials: GltfMaterial[],
  matCache: Map<string, number>,
  floraMatIdx: number,
  leafMatIdx: number,
  toneMats?: WindowToneMaterialIndices,
): ChunkLodMeshes => {
  const tonePositions = reg.windowTones
    ? MODERN_WINDOW_TONES.flatMap((t) => {
        const b = reg.windowTones?.[t];
        return b && b.positions.length > 0 ? [b.positions] : [];
      })
    : [];
  const rawBounds = computePositionsBounds([
    reg.terrain.positions,
    reg.windows.positions,
    ...tonePositions,
    ...(reg.water ? [reg.water.positions] : []),
    ...(reg.flora ? [reg.flora.positions] : []),
  ]);
  const xzHalf = Math.max(rawBounds.halfExtent[0], rawBounds.halfExtent[2]);
  const bounds = {
    center: rawBounds.center,
    halfExtent: [xzHalf, rawBounds.halfExtent[1], xzHalf] as const,
  };
  const prims = buildChunkTerrainPrims(writer, reg, 0, includeUv1, bounds);
  const terrain =
    meshes.push({
      name,
      primitives: prims,
      extras: {
        ashfoxRole: 'terrain',
        ashfoxCastShadow: tier < 2,
        ...(tier === 0 && reg.trimCount ? { ashfoxTrimCount: reg.trimCount } : {}),
      },
    }) - 1;
  const aux = pushChunkAuxMeshes(
    writer,
    meshes,
    name,
    tier,
    reg,
    bounds,
    waterSlices,
    waterBodyMats,
    materials,
    matCache,
    floraMatIdx,
    leafMatIdx,
  );
  const windows = pushChunkWindowMesh(writer, meshes, name, reg, bounds, windowMatIdx, toneMats);
  return { tier, terrain, windows, ...aux, bounds };
};
