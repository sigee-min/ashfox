import { DIRS6 } from '../../../../compiler/structure/gridQuery';
import { structureFrameOffset } from '../../../../compiler/structure/meta/frame';
import { cacheBlockState } from '../../../../compiler/structure/mesh/faceTexture';
import type { TrimOrientedQuad } from '../../../../compiler/structure/trim/trimEaves';
import { writeSpecBoxBounds } from '../../../../compiler/structure/mesh/batch';
import { FACE_BASIS, FACE_CORNER_TABLE } from '../../../../compiler/structure/mesh/lighting';
import { describeBlockState } from '../../../../compiler/structure/tiles/blocks';
import { emitTrimBoxes } from '../../../../compiler/structure/trim/trim';
import type { WorldProduct, WorldStructureRef } from '../../../../compiler/world/contract';
import { placementWorldDirection, placementWorldPoint } from '../../../../compiler/world/footprint';
import { WorldSpatialBins, type WorldXzBounds } from '../../../../compiler/world/spatialBins';
import { stackedPlacements } from '../../../../compiler/world/village/towerStack';
import type { Vec3 } from '../../../../model/identity';
import type { CubeFaceDirection } from '../../../../model/scene';
import { trimSurfaceLayer } from './surfaceRegistry';
import { pushTerrainQuad, type TerrainMeshBuffers } from './worldBuffer';
import type { FaceExposureSampler } from './worldSkyExposure';
import { aoQuadUv1 } from './worldTerrainAo';

type DraftVec = [number, number, number];
const REVERSED_FACE: Readonly<Record<CubeFaceDirection, CubeFaceDirection>> = {
  north: 'south',
  south: 'north',
  east: 'west',
  west: 'east',
  up: 'down',
  down: 'up',
};

interface LocalBoxTrim {
  readonly kind: 'box';
  readonly low: Vec3;
  readonly high: Vec3;
  readonly tile: string;
  readonly skip: number;
}

interface OrientedTrim {
  readonly kind: 'oriented';
  readonly tile: string;
  readonly quad: TrimOrientedQuad;
}

type LocalTrim = LocalBoxTrim | OrientedTrim;

interface WorldBoxTrim {
  readonly kind: 'box';
  readonly low: Vec3;
  readonly high: Vec3;
  readonly faces: readonly CubeFaceDirection[];
  readonly layer: number;
  readonly glass: boolean;
  readonly modernUrban: boolean;
}

type WorldTrim = WorldBoxTrim | OrientedTrim;

const LOCAL_TRIMS = new WeakMap<WorldStructureRef, readonly LocalTrim[]>();
const TRIM_INDEX = new WeakMap<WorldProduct, WorldSpatialBins<WorldTrim>>();

const collectLocalTrims = (ref: WorldStructureRef): readonly LocalTrim[] => {
  const cached = LOCAL_TRIMS.get(ref);
  if (cached) return cached;
  const grid = ref.grid;
  if (!grid) return [];
  const result: LocalTrim[] = [];
  const descriptors = ref.blockDescriptors ?? grid.states.map(describeBlockState);
  const [, dy] = structureFrameOffset(grid);
  const ctx = {
    grid,
    descriptors,
    parsedStates: grid.states.map(cacheBlockState),
    maxY: grid.size[1],
  };
  emitTrimBoxes(
    ctx,
    (pos, _sample, spec, tile, skip) => {
      const low: DraftVec = [0, 0, 0];
      const high: DraftVec = [0, 0, 0];
      writeSpecBoxBounds(low, high, pos, spec, grid.size[0] / 2, grid.size[2] / 2);
      low[1] += dy;
      high[1] += dy;
      result.push({ kind: 'box', low, high, tile, skip });
      return 1;
    },
    (tile, quads) => {
      const shift = ([x, y, z]: Vec3): Vec3 => [x, y + dy, z];
      for (const quad of quads) {
        result.push({
          kind: 'oriented',
          tile,
          quad: mapTrimQuad(quad, shift, quad.normal),
        });
      }
      return quads.length;
    },
  );
  LOCAL_TRIMS.set(ref, result);
  return result;
};

export const faceForNormal = ([x, y, z]: Vec3): CubeFaceDirection =>
  y ? (y > 0 ? 'up' : 'down') : x ? (x > 0 ? 'east' : 'west') : z > 0 ? 'south' : 'north';

const mapTrimQuad = (
  quad: TrimOrientedQuad,
  map: (point: Vec3) => Vec3,
  normal: Vec3,
): TrimOrientedQuad => ({
  v0: map(quad.v0),
  v1: map(quad.v1),
  v2: map(quad.v2),
  v3: map(quad.v3),
  normal,
  uvs: quad.uvs,
});

const addOrientedTrim = (
  index: WorldSpatialBins<WorldTrim>,
  trim: OrientedTrim,
  placement: Parameters<typeof placementWorldPoint>[0],
): void => {
  const quad = mapTrimQuad(
    trim.quad,
    (p) => placementWorldPoint(placement, p),
    placementWorldDirection(placement, trim.quad.normal),
  );
  const x = (quad.v0[0] + quad.v2[0]) * 0.5;
  const z = (quad.v0[2] + quad.v2[2]) * 0.5;
  index.add({ minX: x, maxX: x, minZ: z, maxZ: z }, { ...trim, quad });
};

const indexWorldTrims = (product: WorldProduct): WorldSpatialBins<WorldTrim> => {
  const cached = TRIM_INDEX.get(product);
  if (cached) return cached;
  const index = new WorldSpatialBins<WorldTrim>(product.heightfield.chunkSize);
  for (const settlement of product.settlements) {
    const modernUrban = settlement.regime === 'modern_urban';
    for (const placement of stackedPlacements(settlement.placements)) {
      const ref = product.structures?.[placement.structure];
      if (!ref) continue;
      const directions = DIRS6.map((dir) =>
        faceForNormal(placementWorldDirection(placement, FACE_BASIS[dir].normal)),
      );
      for (const trim of collectLocalTrims(ref)) {
        if (trim.kind === 'oriented') {
          addOrientedTrim(index, trim, placement);
          continue;
        }
        const a = placementWorldPoint(placement, trim.low);
        const b = placementWorldPoint(placement, trim.high);
        const low: Vec3 = [Math.min(a[0], b[0]), a[1], Math.min(a[2], b[2])];
        const high: Vec3 = [Math.max(a[0], b[0]), b[1], Math.max(a[2], b[2])];
        index.add(
          { minX: low[0], maxX: high[0], minZ: low[2], maxZ: high[2] },
          {
            kind: 'box',
            low,
            high,
            faces: directions.filter((_, bit) => (trim.skip & (1 << bit)) === 0),
            layer: trimSurfaceLayer(product, trim.tile),
            glass: trim.tile === 'window_glow',
            modernUrban,
          },
        );
      }
    }
  }
  TRIM_INDEX.set(product, index);
  return index;
};

const faceUv = (corners: readonly number[], low: Vec3, dir: CubeFaceDirection): number[] => {
  const a = dir === 'east' || dir === 'west' ? 2 : 0;
  const b = dir === 'up' || dir === 'down' ? 2 : 1;
  const uv: number[] = [];
  // A face winding can start at its high corner. Integer rebasing from the low
  // bound preserves the repeat phase and keeps the chunk UV stream unsigned.
  const anchorU = Math.floor(low[a]);
  const anchorV = Math.floor(low[b]);
  for (let i = 0; i < 12; i += 3) uv.push(corners[i + a]! - anchorU, corners[i + b]! - anchorV);
  return uv;
};

const quadCenter = (corners: ArrayLike<number>): [number, number, number] => [
  (corners[0]! + corners[3]! + corners[6]! + corners[9]!) * 0.25,
  (corners[1]! + corners[4]! + corners[7]! + corners[10]!) * 0.25,
  (corners[2]! + corners[5]! + corners[8]! + corners[11]!) * 0.25,
];

/** Baked `_SKY_EXPOSURE` of a quad, or open sky when no exposure field is supplied. */
const quadExposure = (
  exposure: FaceExposureSampler | undefined,
  corners: ArrayLike<number>,
  normal: readonly [number, number, number],
): number => (exposure ? exposure(quadCenter(corners), normal) : 1);

/** Clips an axis-aligned face to the chunk with half-open ownership for coplanar faces. */
export const emitChunkArchFace = (
  buf: TerrainMeshBuffers,
  tile: number,
  low: Vec3,
  high: Vec3,
  dir: CubeFaceDirection,
  bounds: WorldXzBounds,
  exposure?: FaceExposureSampler,
): boolean => {
  const normal = FACE_BASIS[dir].normal;
  const reversed = FACE_BASIS[REVERSED_FACE[dir]].normal;
  const a: DraftVec = [Math.max(low[0], bounds.minX), low[1], Math.max(low[2], bounds.minZ)];
  const b: DraftVec = [Math.min(high[0], bounds.maxX), high[1], Math.min(high[2], bounds.maxZ)];
  const min: Vec3 = [bounds.minX, -Infinity, bounds.minZ];
  const max: Vec3 = [bounds.maxX, Infinity, bounds.maxZ];
  for (const axis of [0, 1, 2] as const) {
    if (normal[axis] === 0) {
      if (b[axis] <= a[axis]) return false;
      continue;
    }
    const plane = reversed[axis] > 0 ? low[axis] : high[axis];
    if (plane < min[axis] || plane >= max[axis]) return false;
    a[axis] = b[axis] = plane;
  }
  const corners = FACE_CORNER_TABLE[dir].map((bit, i) => (bit ? b : a)[i % 3]!);
  const uv1 = aoQuadUv1(1, 1, 1, 1, tile);
  const wet = quadExposure(exposure, corners, normal);
  pushTerrainQuad(buf, corners, normal, faceUv(corners, a, dir), uv1, false, undefined, wet);
  return true;
};

const emitOrientedTrim = (
  product: WorldProduct,
  terrain: TerrainMeshBuffers,
  trim: OrientedTrim,
  bounds: WorldXzBounds,
  exposure?: FaceExposureSampler,
): boolean => {
  const { v0, v1, v2, v3, normal, uvs } = trim.quad;
  const x = (v0[0] + v2[0]) * 0.5;
  const z = (v0[2] + v2[2]) * 0.5;
  if (x < bounds.minX || x >= bounds.maxX || z < bounds.minZ || z >= bounds.maxZ) return false;
  const corners = [...v0, ...v1, ...v2, ...v3];
  const uv1 = aoQuadUv1(1, 1, 1, 1, trimSurfaceLayer(product, trim.tile));
  const wet = quadExposure(exposure, corners, normal);
  pushTerrainQuad(terrain, corners, normal, uvs, uv1, false, undefined, wet);
  return true;
};

/**
 * Emits compact trim faces into the owning LOD0 chunk, including crossing trim at chunk seams.
 * Opaque trim carries the chunk's baked `_SKY_EXPOSURE` when `exposure` is supplied.
 */
export const emitChunkArchTrims = (
  product: WorldProduct,
  terrain: TerrainMeshBuffers,
  windows: TerrainMeshBuffers,
  bounds: WorldXzBounds,
  resolveGlassTarget?: (low: Vec3, high: Vec3, modernUrban: boolean) => TerrainMeshBuffers,
  exposure?: FaceExposureSampler,
): number => {
  let count = 0;
  for (const trim of indexWorldTrims(product).query(bounds)) {
    if (trim.kind === 'oriented') {
      count += Number(emitOrientedTrim(product, terrain, trim, bounds, exposure));
      continue;
    }
    const target = trim.glass
      ? (resolveGlassTarget?.(trim.low, trim.high, trim.modernUrban) ?? windows)
      : terrain;
    const wet = trim.glass ? undefined : exposure;
    for (const dir of trim.faces) {
      count += Number(emitChunkArchFace(target, trim.layer, trim.low, trim.high, dir, bounds, wet));
    }
  }
  return count;
};
