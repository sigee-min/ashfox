import { mapTrimQuad, type OrientedTrim } from '../../../../compiler/world/facade';
import { windowToneAt } from '../../../../compiler/world/windowStyle';
import type { WindowTone, WorldProduct } from '../../../../compiler/world/contract';
import { DIRS6 } from '../../../../compiler/structure/spatial';
import { FACE_BASIS, FACE_CORNER_TABLE } from '../../../../compiler/structure/mesh/lighting';
import { placementWorldDirection, placementWorldPoint } from '../../../../compiler/world/footprint';
import { WorldSpatialBins, type WorldXzBounds } from '../../../../compiler/world/spatialBins';
import { stackedPlacements } from '../../../../compiler/world/village/towerStack';
import type { Vec3 } from '../../../../model/identity';
import type { CubeFaceDirection } from '../../../../model/scene';
import { sourceTable, trimSurfaceLayer } from './surfaceRegistry';
import { pushTerrainQuad, type TerrainMeshBuffers } from './worldBuffer';
import type { FaceExposureSampler } from './worldSkyExposure';
import { aoQuadUv1 } from './worldTerrainAo';

interface WorldBoxTrim {
  readonly kind: 'box';
  readonly low: Vec3;
  readonly high: Vec3;
  readonly faces: readonly CubeFaceDirection[];
  readonly layer: number;
  readonly glass: boolean;
  readonly tone: WindowTone;
}

type WorldTrim = WorldBoxTrim | OrientedTrim;

const TRIM_INDEX = new WeakMap<WorldProduct, WorldSpatialBins<WorldTrim>>();

export const faceForNormal = ([x, y, z]: Vec3): CubeFaceDirection =>
  y ? (y > 0 ? 'up' : 'down') : x ? (x > 0 ? 'east' : 'west') : z > 0 ? 'south' : 'north';

const indexWorldTrims = (product: WorldProduct): WorldSpatialBins<WorldTrim> => {
  const cached = TRIM_INDEX.get(product);
  if (cached) return cached;
  const index = new WorldSpatialBins<WorldTrim>(product.heightfield.chunkSize);
  const surface = sourceTable(product);
  for (const settlement of product.settlements) {
    for (const placement of stackedPlacements(settlement.placements)) {
      const ref = product.structures?.[placement.structure];
      if (!ref) continue;
      const directions = DIRS6.map((dir) =>
        faceForNormal(placementWorldDirection(placement, FACE_BASIS[dir].normal)),
      );
      for (const trim of ref.facadeTrim ?? []) {
        if (trim.kind === 'oriented') {
          const quad = mapTrimQuad(
            trim.quad,
            (p) => placementWorldPoint(placement, p),
            placementWorldDirection(placement, trim.quad.normal),
          );
          const x = (quad.v0[0] + quad.v2[0]) * 0.5;
          const z = (quad.v0[2] + quad.v2[2]) * 0.5;
          index.add({ minX: x, maxX: x, minZ: z, maxZ: z }, { ...trim, quad });
          continue;
        }
        const a = placementWorldPoint(placement, trim.low);
        const b = placementWorldPoint(placement, trim.high);
        const low: Vec3 = [Math.min(a[0], b[0]), a[1], Math.min(a[2], b[2])];
        const high: Vec3 = [Math.max(a[0], b[0]), b[1], Math.max(a[2], b[2])];
        const layer = trimSurfaceLayer(product, trim.tile);
        const rec = surface.records[layer]?.value;
        const glass =
          rec?.material === 'glass' ||
          rec?.finish === 'emissive_glass' ||
          surface.traits[layer]?.paneLod !== undefined;
        index.add(
          { minX: low[0], maxX: high[0], minZ: low[2], maxZ: high[2] },
          {
            kind: 'box',
            low,
            high,
            faces: directions.filter((_, bit) => (trim.skip & (1 << bit)) === 0),
            layer,
            glass,
            tone: windowToneAt(
              settlement.windowStyle,
              (low[0] + high[0]) * 0.5,
              (low[1] + high[1]) * 0.5,
              (low[2] + high[2]) * 0.5,
              true,
            ),
          },
        );
      }
    }
  }
  TRIM_INDEX.set(product, index);
  return index;
};

/** Caller-local scratch buffers reused across arch face emissions (never global/shared). */
export interface ArchFaceScratch {
  readonly low: [number, number, number];
  readonly high: [number, number, number];
  readonly corners: number[];
  readonly uvs: number[];
  readonly center: [number, number, number];
  readonly uv1: Map<number, ReturnType<typeof aoQuadUv1>>;
}

export const createArchFaceScratch = (): ArchFaceScratch => ({
  low: [0, 0, 0],
  high: [0, 0, 0],
  corners: new Array<number>(12).fill(0),
  uvs: new Array<number>(8).fill(0),
  center: [0, 0, 0],
  uv1: new Map(),
});

const getUv1 = (scratch: ArchFaceScratch | undefined, tile: number) => {
  if (!scratch) return aoQuadUv1(1, 1, 1, 1, tile);
  let uv1 = scratch.uv1.get(tile);
  if (!uv1) scratch.uv1.set(tile, (uv1 = aoQuadUv1(1, 1, 1, 1, tile)));
  return uv1;
};

/** Baked `_SKY_EXPOSURE` of a quad, or open sky when no exposure field is supplied. */
const quadExposure = (
  exposure: FaceExposureSampler | undefined,
  corners: ArrayLike<number>,
  normal: readonly [number, number, number],
  center?: [number, number, number],
): number => {
  if (!exposure) return 1;
  const c = center ?? [0, 0, 0];
  c[0] = (corners[0]! + corners[3]! + corners[6]! + corners[9]!) * 0.25;
  c[1] = (corners[1]! + corners[4]! + corners[7]! + corners[10]!) * 0.25;
  c[2] = (corners[2]! + corners[5]! + corners[8]! + corners[11]!) * 0.25;
  return exposure(c, normal);
};

/** Clips an axis-aligned face to the chunk with half-open ownership for coplanar faces. */
export const emitChunkArchFace = (
  buf: TerrainMeshBuffers,
  tile: number,
  low: Vec3,
  high: Vec3,
  dir: CubeFaceDirection,
  bounds: WorldXzBounds,
  exposure?: FaceExposureSampler,
  scratch?: ArchFaceScratch,
): boolean => {
  const normal = FACE_BASIS[dir].normal;
  let ax = Math.max(low[0], bounds.minX);
  let ay = low[1];
  let az = Math.max(low[2], bounds.minZ);
  let bx = Math.min(high[0], bounds.maxX);
  let by = high[1];
  let bz = Math.min(high[2], bounds.maxZ);
  if (normal[0] === 0) {
    if (bx <= ax) return false;
  } else if ((ax = bx = normal[0] < 0 ? low[0] : high[0]) < bounds.minX || ax >= bounds.maxX) {
    return false;
  }
  if (normal[1] === 0) {
    if (by <= ay) return false;
  } else if ((ay = by = normal[1] < 0 ? low[1] : high[1]) < -Infinity || ay >= Infinity) {
    return false;
  }
  if (normal[2] === 0) {
    if (bz <= az) return false;
  } else if ((az = bz = normal[2] < 0 ? low[2] : high[2]) < bounds.minZ || az >= bounds.maxZ) {
    return false;
  }
  const corners = scratch ? scratch.corners : new Array<number>(12);
  const uvs = scratch ? scratch.uvs : new Array<number>(8);
  const table = FACE_CORNER_TABLE[dir];
  for (let i = 0; i < 12; i += 3) {
    corners[i] = table[i] ? bx : ax;
    corners[i + 1] = table[i + 1] ? by : ay;
    corners[i + 2] = table[i + 2] ? bz : az;
  }
  // A face winding can start at its high corner. Integer rebasing from the low
  // bound preserves the repeat phase and keeps the chunk UV stream unsigned.
  const a = dir === 'east' || dir === 'west' ? 2 : 0;
  const b = dir === 'up' || dir === 'down' ? 2 : 1;
  const anchorU = Math.floor(a === 0 ? ax : az);
  const anchorV = Math.floor(b === 1 ? ay : az);
  for (let v = 0; v < 4; v += 1) {
    const i = v * 3;
    uvs[v * 2] = corners[i + a]! - anchorU;
    uvs[v * 2 + 1] = corners[i + b]! - anchorV;
  }
  const wet = quadExposure(exposure, corners, normal, scratch?.center);
  pushTerrainQuad(buf, corners, normal, uvs, getUv1(scratch, tile), false, undefined, wet);
  return true;
};

const emitOrientedTrim = (
  product: WorldProduct,
  terrain: TerrainMeshBuffers,
  trim: OrientedTrim,
  bounds: WorldXzBounds,
  exposure: FaceExposureSampler | undefined,
  scratch: ArchFaceScratch,
): boolean => {
  const { v0, v1, v2, v3, normal, uvs } = trim.quad;
  const x = (v0[0] + v2[0]) * 0.5;
  const z = (v0[2] + v2[2]) * 0.5;
  if (x < bounds.minX || x >= bounds.maxX || z < bounds.minZ || z >= bounds.maxZ) return false;
  const { corners } = scratch;
  for (let k = 0; k < 3; k += 1) {
    corners[k] = v0[k]!;
    corners[k + 3] = v1[k]!;
    corners[k + 6] = v2[k]!;
    corners[k + 9] = v3[k]!;
  }
  const wet = quadExposure(exposure, corners, normal, scratch.center);
  const uv1 = getUv1(scratch, trimSurfaceLayer(product, trim.tile));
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
  resolveGlassTarget?: (tone: WindowTone) => TerrainMeshBuffers,
  exposure?: FaceExposureSampler,
): number => {
  const trims = indexWorldTrims(product).query(bounds);
  if (trims.length === 0) return 0;
  const scratch = createArchFaceScratch();
  let count = 0;
  for (const trim of trims) {
    if (trim.kind === 'oriented') {
      count += Number(emitOrientedTrim(product, terrain, trim, bounds, exposure, scratch));
      continue;
    }
    const target = trim.glass ? (resolveGlassTarget?.(trim.tone) ?? windows) : terrain;
    const wet = trim.glass ? undefined : exposure;
    for (const dir of trim.faces) {
      count += Number(
        emitChunkArchFace(target, trim.layer, trim.low, trim.high, dir, bounds, wet, scratch),
      );
    }
  }
  return count;
};
