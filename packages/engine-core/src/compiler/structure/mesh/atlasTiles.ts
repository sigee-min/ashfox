import { type LocalBoxSpec } from './shapes';
import type { Vec3 } from '../../../model/identity';
import { CUBE_FACE_FRAMES, type CubeFaceDirection } from '../../../model/scene';
import { type TextureAsset } from '../../../model/texture';
import { stateParts } from '../../../project/structure/block';
import type { CardinalFacing } from '../../../project/structure/contract';
import type { ParsedBlockState } from '../../../project/structure/state';
import {
  publishReadonly,
  readonlyByteCache,
  type ReadonlyFloat32Array,
  type ReadonlyUint8Array,
} from '../../../readonlyBuffer';
import { type AshfoxBlockSettings } from '../../../settings/index';
import { SRGB_BYTE_TO_LINEAR } from '../../../textures/colorSpace';
import { CANOPY_MIN_INTERIOR_AO } from '../../../../../library/sdk/spec/voxelGi';
import {
  baseTileId,
  isClosedLeaf,
  isMasonryCapTile,
} from '../../../textures/surface/materials/shared';
import { assertSurfaceTilePx } from '../../../textures/surface/pbrPack';
import { clamp01, linearChannelToSrgb, srgbChannelToLinear } from '@ashfox/internal-contracts';
import type { BatchLayer, UvRemapRect } from '../contract';
import type { BlockDescriptor, GridState } from '../tiles';
import { resolveSurfaceDescriptor, resolveSurfaceTile } from '../../surface/layer';
import { surfaceIndex, surfaceOf, type SurfaceCatalog } from '../../surface/surfaceLookup';

export const blockSettingsKey = (blocks: AshfoxBlockSettings): string => String(blocks.maxColors);

const ALBEDO_CACHE = new Map<string, Vec3 | null>();

export const tileMeanSrgb = (
  tileId: string,
  catalog: SurfaceCatalog,
  blocks: AshfoxBlockSettings,
): Vec3 | null => {
  const capacity = surfaceIndex(catalog).size;
  const key = `${blockSettingsKey(blocks)}|${tileIdentity(catalog, tileId)}`;
  const cached = ALBEDO_CACHE.get(key);
  if (cached !== undefined) {
    ALBEDO_CACHE.delete(key);
    ALBEDO_CACHE.set(key, cached);
    return cached;
  }
  const surf = cachedStructureTile(catalog, tileId, blocks);
  const bytes = surf.rgba;
  let [lr, lg, lb, w] = [0, 0, 0, 0];
  for (let i = 0; i < surf.size * surf.size * 4; i += 4) {
    if (bytes[i + 3] === 0) continue;
    lr += SRGB_BYTE_TO_LINEAR[bytes[i]!]!;
    lg += SRGB_BYTE_TO_LINEAR[bytes[i + 1]!]!;
    lb += SRGB_BYTE_TO_LINEAR[bytes[i + 2]!]!;
    w += 1;
  }
  const out: Vec3 | null =
    w > 0
      ? [linearChannelToSrgb(lr / w), linearChannelToSrgb(lg / w), linearChannelToSrgb(lb / w)]
      : null;
  while (ALBEDO_CACHE.size >= capacity && ALBEDO_CACHE.size > 0) {
    ALBEDO_CACHE.delete(ALBEDO_CACHE.keys().next().value!);
  }
  ALBEDO_CACHE.set(key, out);
  return out;
};

export const cachedTileLinearRgb = (
  catalog: SurfaceCatalog | undefined,
  tileId: string,
  cache: Map<string, Vec3>,
  fallback: Vec3,
  blocks: AshfoxBlockSettings,
): Vec3 => {
  const hit = cache.get(tileId);
  if (hit) return hit;
  const srgb = catalog ? tileMeanSrgb(tileId, catalog, blocks) : null;
  const rgb: Vec3 = srgb
    ? [srgbChannelToLinear(srgb[0]), srgbChannelToLinear(srgb[1]), srgbChannelToLinear(srgb[2])]
    : fallback;
  cache.set(tileId, rgb);
  return rgb;
};

export const tileIdentity = (catalog: SurfaceCatalog, id: string) => {
  const { value, recipe, pbrMaps, family, porosity } = surfaceOf(catalog, baseTileId(id));
  const digests = pbrMaps
    ? [pbrMaps.digests.albedo, pbrMaps.digests.normal, pbrMaps.digests.height, pbrMaps.digests.orm]
    : null;
  return JSON.stringify([
    isClosedLeaf(id) ? 'closed' : isMasonryCapTile(id) ? 'cap' : 'wall',
    value,
    recipe.value,
    family,
    porosity,
    digests,
  ]);
};

type CachedStructureSurface = Omit<
  StructureProceduralSurface,
  'rgba' | 'alphaMask' | 'height' | 'basinPotential' | 'ao' | 'roughness' | 'metallic' | 'normals'
> & {
  readonly rgba: ReadonlyUint8Array;
  readonly alphaMask: ReadonlyUint8Array;
  readonly height: ReadonlyFloat32Array;
  readonly basinPotential: ReadonlyFloat32Array;
  readonly ao: ReadonlyFloat32Array;
  readonly roughness: ReadonlyFloat32Array;
  readonly metallic: ReadonlyFloat32Array;
  readonly normals: ReadonlyFloat32Array;
};

const publishSurface = (surface: StructureProceduralSurface): CachedStructureSurface => ({
  ...surface,
  rgba: publishReadonly(surface.rgba),
  alphaMask: publishReadonly(surface.alphaMask),
  height: publishReadonly(surface.height),
  basinPotential: publishReadonly(surface.basinPotential),
  ao: publishReadonly(surface.ao),
  roughness: publishReadonly(surface.roughness),
  metallic: publishReadonly(surface.metallic),
  normals: publishReadonly(surface.normals),
});

const SURFACE_CACHE_BYTES = 64 * 1024 * 1024;

const surfaceBoundary = readonlyByteCache<CachedStructureSurface>(SURFACE_CACHE_BYTES, (s) => [
  s.rgba,
  s.alphaMask,
  s.height,
  s.basinPotential,
  s.ao,
  s.roughness,
  s.metallic,
  s.normals,
]);

/** Cached procedural structure surface shared by atlas packing and LOD albedo. */
export const cachedStructureTile = (
  catalog: SurfaceCatalog,
  tileId: string,
  blocks: AshfoxBlockSettings,
): CachedStructureSurface => {
  const key = `${blockSettingsKey(blocks)}|${tileIdentity(catalog, tileId)}`;
  let hit = surfaceBoundary.get(key);
  if (!hit) {
    hit = isClosedLeaf(tileId)
      ? closeLeaf(cachedStructureTile(catalog, baseTileId(tileId), blocks))
      : publishSurface(bakeStructureTile(catalog, tileId, blocks));
    surfaceBoundary.set(key, hit);
  }
  return hit;
};

// The cutout already carries dilated leaf colours. Sample a shifted, soft layer
// through its holes so the backing has depth without a second surface.
function closeLeaf(tile: CachedStructureSurface): CachedStructureSurface {
  const { size, rgba: source } = tile;
  const rgba = Uint8Array.from(source);
  for (let i = 0; i < size * size; i++) {
    if (source[4 * i + 3]) continue;
    const x = (i % size) + Math.floor(size / 3),
      y = Math.floor(i / size) + Math.floor(size / 2);
    for (let c = 0; c < 3; c++) {
      let sum = 0;
      for (let dy = -1; dy <= 1; dy++)
        for (let dx = -1; dx <= 1; dx++)
          sum +=
            SRGB_BYTE_TO_LINEAR[source[4 * (((y + dy) % size) * size + ((x + dx) % size)) + c]!]!;
      rgba[4 * i + c] = Math.round(255 * linearChannelToSrgb((sum * CANOPY_MIN_INTERIOR_AO) / 9));
    }
    rgba[4 * i + 3] = 255;
  }
  return {
    ...tile,
    rgba: publishReadonly(rgba),
    alphaMask: publishReadonly(new Uint8Array(size * size).fill(1)),
  };
}

interface StructureProceduralSurface {
  readonly size: number;
  readonly rgba: Uint8Array;
  /** Texel displacement in metres. */
  readonly height: Float32Array;
  readonly reliefDepthM: number;
  readonly basinPotential: Float32Array;
  readonly ao: Float32Array;
  readonly roughness: Float32Array;
  readonly metallic: Float32Array;
  readonly normals: Float32Array;
  readonly alphaMask: Uint8Array;
}

const bakeStructureTile = (
  catalog: SurfaceCatalog,
  tileId: string,
  blocks: AshfoxBlockSettings,
): StructureProceduralSurface => {
  const record = surfaceOf(catalog, baseTileId(tileId));
  const { recipe, value } = record;
  // One tile covers one block face: the pack's `size` is its visible texel grid.
  const size = assertSurfaceTilePx(recipe.value.size);
  const descriptor = resolveSurfaceDescriptor(record);
  const tile = resolveSurfaceTile(record, size, blocks, descriptor, isMasonryCapTile(tileId));
  const { rgba, height, roughness } = tile;
  const alphaMask = new Uint8Array(size * size);
  for (let i = 0; i < height.length; i++) {
    alphaMask[i] = rgba[4 * i + 3]! > 0 ? 1 : 0;
  }
  const metallic = new Float32Array(height.length);
  if (value.metallic !== undefined || !tile.metallicMap) {
    metallic.fill(value.metallic ?? recipe.value.metallic);
  } else {
    for (let i = 0; i < height.length; i++) metallic[i] = tile.metallicMap[i]! / 255;
  }

  return {
    size,
    rgba,
    height,
    roughness,
    alphaMask,
    normals: tile.normals,
    basinPotential: tile.basinPotential,
    ao: tile.ao,
    reliefDepthM: descriptor.reliefDepthM,
    metallic,
  };
};

export const packedU = (rect: UvRemapRect, u: number) => rect.u0 + u * rect.uSpan;

export const packedV = (rect: UvRemapRect, v: number) => rect.v0 + v * rect.vSpan;

function appendRect(
  out: number[],
  count: number,
  left: number,
  top: number,
  right: number,
  bottom: number,
) {
  for (let i = 0; i < count; i++) out.push(left, top, right, bottom);
}

export function appendPackedBounds(
  out: number[],
  bounds: readonly number[],
  vertices: number,
  rect: UvRemapRect,
) {
  if (!bounds.length) return appendRect(out, vertices, 0, 0, 0, 0);
  for (let i = 0; i < bounds.length; i += 4) {
    if (bounds[i] === bounds[i + 2] || bounds[i + 1] === bounds[i + 3]) {
      appendRect(out, 1, 0, 0, 0, 0);
      continue;
    }
    appendRect(
      out,
      1,
      packedU(rect, bounds[i]!),
      packedV(rect, bounds[i + 1]!),
      packedU(rect, bounds[i + 2]!),
      packedV(rect, bounds[i + 3]!),
    );
  }
}

// Only axis-aligned UV rectangles can be protected by the shader's four limits.
// Check the perimeter before welding, while each polygon owns its vertices.
function isRectangle(uvs: ArrayLike<number>, start: number, end: number): boolean {
  if (end - start !== 8) return false;
  const u0 = uvs[start],
    v0 = uvs[start + 1],
    u2 = uvs[start + 4],
    v2 = uvs[start + 5];
  return (
    (u0 === uvs[start + 2] &&
      v2 === uvs[start + 3] &&
      u2 === uvs[start + 6] &&
      v0 === uvs[start + 7]) ||
    (u2 === uvs[start + 2] &&
      v0 === uvs[start + 3] &&
      u0 === uvs[start + 6] &&
      v2 === uvs[start + 7])
  );
}

/** A repeating standalone face addresses the local tile. Demotion supplies
 * one face per tile, so fractional end segments retain their real edges. */
function appendFace(out: number[], uvs: ArrayLike<number>, start: number, end: number): void {
  const count = (end - start) / 2;
  if (!isRectangle(uvs, start, end)) return appendRect(out, count, 0, 0, 0, 0);
  const u0 = Math.min(uvs[start]!, uvs[start + 4]!);
  const v0 = Math.min(uvs[start + 1]!, uvs[start + 5]!);
  const u1 = Math.max(uvs[start]!, uvs[start + 4]!);
  const v1 = Math.max(uvs[start + 1]!, uvs[start + 5]!);
  const x = Math.floor(u0),
    y = Math.floor(v0);
  const left = u1 > x + 1 ? 0 : clamp01(u0 - x);
  const right = clamp01(u1 - x);
  const top = v1 > y + 1 ? 0 : clamp01(v0 - y);
  const bottom = clamp01(v1 - y);
  appendRect(out, count, left, top, right, bottom);
}

/** Quad streams are face-local until welding. Only newly split faces need new bounds. */
export function appendQuadBounds(out: number[], uvs: ArrayLike<number>, start = 0): void {
  for (let i = start; i < uvs.length; i += 8) appendFace(out, uvs, i, i + 8);
}

/** As `appendQuadBounds`, for faces that repeat their tile: the whole UV rectangle of each quad. */
export function appendRepeatBounds(out: number[], uvs: ArrayLike<number>): void {
  for (let i = 0; i < uvs.length; i += 8) {
    let [u0, v0, u1, v1] = [0, 0, 0, 0];
    if (isRectangle(uvs, i, i + 8)) {
      u0 = Math.min(uvs[i]!, uvs[i + 4]!);
      v0 = Math.min(uvs[i + 1]!, uvs[i + 5]!);
      u1 = Math.max(uvs[i]!, uvs[i + 4]!);
      v1 = Math.max(uvs[i + 1]!, uvs[i + 5]!);
    }
    appendRect(out, 4, u0, v0, u1, v1);
  }
}

/** Prop meshes emit independent polygon fans with contiguous vertex ranges. */
export function propFaceBounds(
  uvs: ArrayLike<number> | undefined,
  indices: ArrayLike<number>,
): number[] {
  const out: number[] = [];
  if (!uvs) return out;
  let start = 0;
  for (let i = 0; i < indices.length;) {
    const end = Math.max(indices[i]!, indices[i + 1]!, indices[i + 2]!) + 1;
    i += 3;
    let next = end;
    while (i < indices.length && Math.min(indices[i]!, indices[i + 1]!, indices[i + 2]!) < next) {
      next = Math.max(next, indices[i]! + 1, indices[i + 1]! + 1, indices[i + 2]! + 1);
      i += 3;
    }
    appendFace(out, uvs, start * 2, next * 2);
    start = next;
  }
  return out;
}

type PillarAxis = 'x' | 'y' | 'z';

export interface CachedBlockState {
  readonly parsed: ParsedBlockState;
  readonly facing: CardinalFacing;
  readonly axis: PillarAxis;
}

/** The one parse of a palette state every structure mesher reads (facing and pillar axis). */
export const cacheBlockState = (state: GridState): CachedBlockState => {
  const parsed = stateParts(state);
  const f = parsed.properties.facing;
  const a = parsed.properties.axis;
  return {
    parsed,
    facing: f === 'south' || f === 'east' || f === 'west' ? f : 'north',
    axis: a === 'x' || a === 'z' ? a : 'y',
  };
};

const AXIS_INDEX: Readonly<Record<PillarAxis, 0 | 1 | 2>> = { x: 0, y: 1, z: 2 };

/**
 * Tile of a whole-block face. A pillar's end faces lie on its `axis` (Minecraft `axis=x|y|z`):
 * the positive end takes `top`, the negative end `bottom`, every other face `side`.
 * Living tree structures (`continuousBark`) wrap bark logs continuously over branch tips/joints.
 */
export const tileForFace = (
  d: BlockDescriptor,
  dir: CubeFaceDirection,
  state: Pick<CachedBlockState, 'facing' | 'axis'>,
  continuousBark = false,
): string => {
  if (continuousBark && d.bark) return d.side;
  if (d.pillar && state.axis !== 'y') {
    const n = CUBE_FACE_FRAMES[dir].normal[AXIS_INDEX[state.axis]];
    return n > 0 ? d.top : n < 0 ? d.bottom : d.side;
  }
  return dir === 'up' ? d.top : dir === 'down' ? d.bottom : dir === state.facing ? d.front : d.side;
};

/**
 * True when a pillar side face must turn its tile a quarter so the grain runs along the axis:
 * a horizontal pillar's side faces whose face-u axis is the pillar axis.
 */
export const isPillarSideRotated = (
  d: BlockDescriptor,
  dir: CubeFaceDirection,
  axis: PillarAxis,
): boolean => d.pillar && axis !== 'y' && CUBE_FACE_FRAMES[dir].uAxis[AXIS_INDEX[axis]] !== 0;

export const tileForBoxFace = (
  d: BlockDescriptor,
  s: LocalBoxSpec,
  dir: CubeFaceDirection,
  state: Pick<CachedBlockState, 'facing' | 'axis'>,
  continuousBark = false,
): string => s.tileOverride ?? (s.role ? d[s.role] : tileForFace(d, dir, state, continuousBark));

/** Writes the four corner UVs in `pushQuad` corner order (bottom-left, bottom-right, top-right, top-left). */
export const writeQuadUv = (
  uvs: number[],
  pu: number,
  pv: number,
  uSpan: number,
  vSpan: number,
): void => {
  uvs[0] = pu;
  uvs[1] = pv + vSpan;
  uvs[2] = pu + uSpan;
  uvs[3] = pv + vSpan;
  uvs[4] = pu + uSpan;
  uvs[5] = pv;
  uvs[6] = pu;
  uvs[7] = pv;
};

/**
 * As `writeQuadUv` with the tile turned a quarter: tile u runs up the face and tile v runs along
 * the face-u axis. `pu`/`uSpan` and `pv`/`vSpan` still describe the face's own u and v extents.
 */
export const writeQuadUvRotated = (
  uvs: number[],
  pu: number,
  pv: number,
  uSpan: number,
  vSpan: number,
): void => {
  uvs[0] = pv;
  uvs[1] = pu;
  uvs[2] = pv;
  uvs[3] = pu + uSpan;
  uvs[4] = pv + vSpan;
  uvs[5] = pu + uSpan;
  uvs[6] = pv + vSpan;
  uvs[7] = pu;
};

/**
 * Tile-space origin of a face sub-rectangle, Minecraft auto-UV convention (u along the face
 * basis u axis, v down the face; down faces read v = 1 - z). `a0..a1` spans the face's
 * horizontal grid axis (x, or z on east/west) and `b0..b1` its other axis (y, or z on up/down),
 * both in block units [0, 1]. Adjacent sub-rectangles of one face therefore sample continuous UVs.
 */
export const faceUvOrigin = (
  dir: CubeFaceDirection,
  a0: number,
  a1: number,
  b0: number,
  b1: number,
): readonly [number, number] => {
  const { uSign, vSign } = CUBE_FACE_FRAMES[dir];
  return [uSign < 0 ? 1 - a1 : a0, vSign < 0 ? b0 : 1 - b1];
};

const tileShift = (v0: number, v1: number): number => {
  const k = Math.floor(v0 + 1e-6);
  return v1 - k <= 1 + 1e-6 ? k : 0;
};

/** Writes local [0..1] UVs for non-repeating sub-voxel and trim boxes. */
export const writeSpecBoxUv = (dir: CubeFaceDirection, spec: LocalBoxSpec, uvs: number[]): void => {
  const [, a, b] = CUBE_FACE_FRAMES[dir].axes;
  const [ra0, ra1, rb0, rb1] = [
    spec.from[a] / 16,
    spec.to[a] / 16,
    spec.from[b] / 16,
    spec.to[b] / 16,
  ];
  const [ka, kb] = [tileShift(ra0, ra1), tileShift(rb0, rb1)];
  const [a0, a1] = ka !== 0 ? [Math.max(0, ra0 - ka), Math.min(1, ra1 - ka)] : [ra0, ra1];
  const [b0, b1] = kb !== 0 ? [Math.max(0, rb0 - kb), Math.min(1, rb1 - kb)] : [rb0, rb1];
  const [pu, pv] = faceUvOrigin(dir, a0, a1, b0, b1);
  const [du, dv] = [Math.min(1, Math.max(0, a1 - a0)), Math.min(1, Math.max(0, b1 - b0))];
  writeQuadUv(uvs, pu >= 0 && pu + du <= 1 ? pu : 0, pv >= 0 && pv + dv <= 1 ? pv : 0, du, dv);
};

export const renderModeForLayer = (layer: BatchLayer): TextureAsset['renderMode'] => {
  if (layer === 'emissive') return 'emissive';
  if (layer === 'translucent') return 'layered';
  return 'default';
};

export const renderSidesForLayer = (layer: BatchLayer): TextureAsset['renderSides'] =>
  layer === 'cutout' || layer === 'translucent' ? 'double' : 'auto';

export const packUnit = (v: number): number => Math.round((v * 0.5 + 0.5) * 255);

export interface SheetBuffers {
  readonly pomDepthM: number;
  readonly width: number;
  readonly height: number;
  readonly baseRgba: Uint8Array;
  readonly mrRgba: Uint8Array;
  readonly normRgba: Uint8Array;
}

export const createSheetBuffers = (
  width: number,
  height: number,
  alpha: 0 | 255,
  pomDepthM: number,
): SheetBuffers => {
  const len = width * height * 4;
  const baseRgba = new Uint8Array(len);
  const mrRgba = new Uint8Array(len);
  const normRgba = new Uint8Array(len);
  for (let i = 0; i < len; i += 4) {
    baseRgba[i + 3] = alpha;
    mrRgba[i] = 255;
    mrRgba[i + 1] = 220;
    mrRgba[i + 3] = 128;
    normRgba[i] = 128;
    normRgba[i + 1] = 128;
    normRgba[i + 2] = 255;
  }
  return { pomDepthM, width, height, baseRgba, mrRgba, normRgba };
};
