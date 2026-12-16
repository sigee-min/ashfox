import type { GltfMesh, GltfPrimitive } from '../contract';
import type { GltfBinaryWriter } from '../mesh/binary';
import {
  compileQuantizedGltfPrimitive,
  faceEdgeStream,
  faceStStream,
  lightBakeStream,
} from '../mesh/primitive';
import { computePositionsBounds, normalizePositionsWithBounds } from '../mesh/vertexLayout';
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

const buildChunkTerrainPrims = (
  writer: GltfBinaryWriter,
  reg: VoxelRegionMesh,
  terrainMatIdx: number,
  includeUv1: boolean,
  bounds: ReturnType<typeof computePositionsBounds>,
) => {
  const hasSubSky = hasAttenuatedStream(reg.terrain, reg.terrain.skyAccess);
  const hasShelter = hasAttenuatedStream(reg.terrain, reg.terrain.skyExposure);
  const scaledUvs = reg.terrain.uvs.map((v) => Math.round(v * TERRAIN_UV_UNIT_SCALE));
  const vertexCount = reg.terrain.positions.length / 3;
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
      hasShelter ? reg.terrain.skyExposure : undefined,
      lightBakeStream(reg.terrain.lightBake, vertexCount),
      undefined,
      faceEdgeStream(reg.terrain.faceEdge, vertexCount),
      faceStStream(reg.terrain.faceSt, vertexCount),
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
  tier: 0 | 1 | 2,
  reg: VoxelRegionMesh,
  bounds: ReturnType<typeof computePositionsBounds>,
  waterSlices: readonly WaterBodySlice[],
  waterBodyMats: ReadonlyMap<number, WaterBodyMaterialIndices>,
  floraMatIdx: number,
  leafMatIdx: number,
): {
  readonly water: number;
  readonly flora: number;
  readonly leaves: number;
} => {
  const waterPrims =
    waterSlices.length > 0 && waterBodyMats.size > 0
      ? compileWaterBodyPrimitives(writer, waterSlices, waterBodyMats)
      : [];
  const water =
    waterPrims.length > 0
      ? meshes.push({
          name: `${name}_water`,
          primitives: waterPrims,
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
          extras: { ashfoxRole: 'leaf_shell', ashfoxCastShadow: tier < 2 },
        }) - 1
      : -1;
  return { water, flora, leaves };
};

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
    tier,
    reg,
    bounds,
    waterSlices,
    waterBodyMats,
    floraMatIdx,
    leafMatIdx,
  );
  const windows = pushChunkWindowMesh(writer, meshes, name, reg, bounds, windowMatIdx, toneMats);
  return { tier, terrain, windows, ...aux, bounds };
};
