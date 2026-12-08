import type { GltfMesh } from '../contract';
import type { GltfBinaryWriter } from '../mesh/binary';
import { compileQuantizedGltfPrimitive } from '../mesh/primitive';
import { computePositionsBounds, normalizePositionsWithBounds } from '../mesh/vertexLayout';
import type { TerrainMeshBuffers } from './worldBuffer';
import { TERRAIN_UV_UNIT_SCALE } from './worldChunk';
import { compileFloraPrimitive } from './worldFlora';
import { compileLeafBlocksPrimitive } from './worldLeafBlocks';
import type { VoxelRegionMesh } from './worldMesh';
import { compileWaterPrimitives } from './worldWaterLook';

export const hasValidUv1 = (buf: TerrainMeshBuffers): boolean =>
  Boolean(buf.uv1 && buf.uv1.length > 0 && buf.uv1.length === (buf.positions.length / 3) * 2);

const buildChunkTerrainPrims = (
  writer: GltfBinaryWriter,
  reg: VoxelRegionMesh,
  terrainMatIdx: number,
  includeUv1: boolean,
  bounds: ReturnType<typeof computePositionsBounds>,
) => {
  const hasSubSky = Boolean(
    reg.terrain.skyAccess &&
    reg.terrain.skyAccess.length === reg.terrain.positions.length / 3 &&
    reg.terrain.skyAccess.some((v) => v < 0.999),
  );
  const scaledUvs = reg.terrain.uvs.map((v) => Math.round(v * TERRAIN_UV_UNIT_SCALE));
  return [
    compileQuantizedGltfPrimitive(
      writer,
      reg.terrain.positions,
      reg.terrain.normals,
      scaledUvs,
      reg.terrain.indices,
      bounds,
      (transform) => {
        if (transform) throw new Error('Chunk terrain UVs exceed the fixed-point encoding range');
        return terrainMatIdx;
      },
      undefined,
      () => false,
      includeUv1 ? reg.terrain.uv1 : undefined,
      hasSubSky ? reg.terrain.skyAccess : undefined,
    ),
  ];
};

export interface ChunkLodMeshes {
  readonly tier: 0 | 1 | 2;
  readonly terrain: number;
  readonly windows: number;
  readonly water: number;
  readonly flora: number;
  readonly leaves: number;
  readonly bounds: ReturnType<typeof computePositionsBounds>;
}

const pushChunkAuxMeshes = (
  writer: GltfBinaryWriter,
  meshes: GltfMesh[],
  name: string,
  reg: VoxelRegionMesh,
  bounds: ReturnType<typeof computePositionsBounds>,
  waterMatIdx: number,
  cascadeMatIdx: number,
  floraMatIdx: number,
  leafMatIdx: number,
): {
  readonly water: number;
  readonly flora: number;
  readonly leaves: number;
} => {
  const water =
    reg.water && waterMatIdx >= 0
      ? meshes.push({
          name: `${name}_water`,
          primitives: compileWaterPrimitives(writer, reg.water, waterMatIdx, cascadeMatIdx),
          extras: { ashfoxRole: 'water', ashfoxCastShadow: false },
        }) - 1
      : -1;
  const flora =
    reg.flora && floraMatIdx >= 0
      ? meshes.push({
          name: `${name}_flora`,
          primitives: [
            compileFloraPrimitive(
              writer,
              {
                ...reg.flora,
                positions: normalizePositionsWithBounds(reg.flora.positions, bounds),
              },
              floraMatIdx,
            ),
          ],
          extras: { ashfoxRole: 'flora_ground', ashfoxCastShadow: false },
        }) - 1
      : -1;
  const leaves =
    reg.leaves && leafMatIdx >= 0
      ? meshes.push({
          name: `${name}_leaves`,
          primitives: [compileLeafBlocksPrimitive(writer, reg.leaves, bounds, leafMatIdx)],
          extras: { ashfoxRole: 'leaf_shell', ashfoxCastShadow: false },
        }) - 1
      : -1;
  return { water, flora, leaves };
};

const pushChunkWindowMesh = (
  writer: GltfBinaryWriter,
  meshes: GltfMesh[],
  name: string,
  window: TerrainMeshBuffers,
  bounds: ReturnType<typeof computePositionsBounds>,
  windowMatIdx: number,
): number => {
  return windowMatIdx < 0
    ? -1
    : meshes.push({
        name: `${name}_windows`,
        primitives: [
          compileQuantizedGltfPrimitive(
            writer,
            window.positions,
            window.normals,
            undefined,
            window.indices,
            bounds,
            () => windowMatIdx,
          ),
        ],
      }) - 1;
};

export const pushChunkLodMesh = (
  writer: GltfBinaryWriter,
  meshes: GltfMesh[],
  name: string,
  tier: 0 | 1 | 2,
  reg: VoxelRegionMesh,
  windowMatIdx: number,
  includeUv1: boolean,
  waterMatIdx: number,
  cascadeMatIdx: number,
  floraMatIdx: number,
  leafMatIdx: number,
): ChunkLodMeshes => {
  const rawBounds = computePositionsBounds([
    reg.terrain.positions,
    reg.windows.positions,
    ...(reg.water ? [reg.water.positions] : []),
    ...(reg.flora ? [reg.flora.positions] : []),
    ...(reg.leaves ? [reg.leaves.positions] : []),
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
    reg,
    bounds,
    waterMatIdx,
    cascadeMatIdx,
    floraMatIdx,
    leafMatIdx,
  );
  const windows = pushChunkWindowMesh(writer, meshes, name, reg.windows, bounds, windowMatIdx);
  return { tier, terrain, windows, ...aux, bounds };
};
