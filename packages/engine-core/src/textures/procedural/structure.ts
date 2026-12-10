import {
  publishReadonly,
  readonlyCache,
  type ReadonlyUint8Array,
  type ReadonlyFloat32Array,
} from '../../readonlyBuffer';
import { clamp, clamp01 } from '@ashfox/internal-contracts';
import {
  DEFAULT_ASHFOX_SETTINGS,
  type AshfoxBlockSettings,
  type BlockTilePx,
} from '../../settings';
import { linearChannelToSrgb } from '../colorSpace';
import { computePixelCavityAo, wornRoughness, writeSobelNormal } from './noise';
import type { StructureTexel } from './structureBase';
import { STRUCTURE_TILE_SPECS } from './structureSpecs';

interface StructureProceduralSurface {
  readonly size: number;
  readonly rgba: Uint8Array;
  /** Texel displacement in metres. */
  readonly height: Float32Array;
  readonly reliefDepthM: number;
  readonly ao: Float32Array;
  readonly roughness: Float32Array;
  readonly metallic: Float32Array;
  readonly normals: Float32Array;
  readonly alphaMask: Uint8Array;
}

export const STRUCTURE_TILE_IDS: ReadonlySet<string> = new Set(Object.keys(STRUCTURE_TILE_SPECS));

export const isSeedInvariantStructureTile = (tileId: string): boolean =>
  STRUCTURE_TILE_SPECS[tileId]?.seedInvariant === true;

const wrapIdx = (v: number, n: number): number => (v < 0 ? v + n : v >= n ? v - n : v);

const computeAoAndNormals = (
  height: Float32Array,
  alphaMask: Uint8Array,
  n: number,
  aoStrength: number,
  normalDepthM: number,
): { readonly ao: Float32Array; readonly normals: Float32Array } => {
  const ao = new Float32Array(n * n);
  const normals = new Float32Array(n * n * 3);
  const step = Math.max(1, Math.round(n / 64));
  const scale = normalDepthM * n;
  for (let y = 0; y < n; y += 1) {
    const ym1 = wrapIdx(y - 1, n) * n;
    const y0 = y * n;
    const yp1 = wrapIdx(y + 1, n) * n;
    const yms = wrapIdx(y - step, n) * n;
    const yps = wrapIdx(y + step, n) * n;
    for (let x = 0; x < n; x += 1) {
      const i = y0 + x;
      if (alphaMask[i] === 0) {
        ao[i] = 1;
        normals[i * 3 + 2] = 1;
        continue;
      }
      const xm1 = wrapIdx(x - 1, n);
      const xp1 = wrapIdx(x + 1, n);
      const xms = wrapIdx(x - step, n);
      const xps = wrapIdx(x + step, n);
      const avgNear =
        (height[y0 + xm1]! + height[y0 + xp1]! + height[ym1 + x]! + height[yp1 + x]!) * 0.25;
      const avgWide =
        (height[yms + xms]! + height[yms + xps]! + height[yps + xms]! + height[yps + xps]!) * 0.25;
      ao[i] = computePixelCavityAo(height[i]!, avgNear, avgWide, aoStrength);
      writeSobelNormal(
        normals,
        i,
        height[ym1 + xm1]!,
        height[ym1 + x]!,
        height[ym1 + xp1]!,
        height[y0 + xm1]!,
        height[y0 + xp1]!,
        height[yp1 + xm1]!,
        height[yp1 + x]!,
        height[yp1 + xp1]!,
        scale,
      );
    }
  }
  return { ao, normals };
};

/** Synthesizes one 1m = 128px continuous mathematical PBR + Height + Cavity AO + Normal structure surface. */
export const synthesizeProceduralStructureTile = (
  tileId: string,
  size: BlockTilePx = DEFAULT_ASHFOX_SETTINGS.blocks.tilePx,
  seed = 1,
  blocks: AshfoxBlockSettings = DEFAULT_ASHFOX_SETTINGS.blocks,
): StructureProceduralSurface => {
  const spec = STRUCTURE_TILE_SPECS[tileId];
  if (!spec) throw new Error(`Unknown procedural structure tile: ${tileId}`);
  const count = size * size;
  const rgba = new Uint8Array(count * 4);
  const height = new Float32Array(count);
  const roughness = new Float32Array(count);
  const metallic = new Float32Array(count);
  const alphaMask = new Uint8Array(count);
  for (let y = 0; y < size; y += 1) {
    const v = (y + 0.5) / size;
    for (let x = 0; x < size; x += 1) {
      const u = (x + 0.5) / size;
      const px: StructureTexel = spec.sample(u, v, seed);
      const i = y * size + x;
      const a = px.alpha ?? 255;
      rgba[i * 4] = Math.round(linearChannelToSrgb(px.rgb[0]) * 255);
      rgba[i * 4 + 1] = Math.round(linearChannelToSrgb(px.rgb[1]) * 255);
      rgba[i * 4 + 2] = Math.round(linearChannelToSrgb(px.rgb[2]) * 255);
      rgba[i * 4 + 3] = a;
      const normalizedHeight = Math.fround(clamp01(px.height));
      height[i] = normalizedHeight;
      roughness[i] =
        spec.metallic > 0 || (px.metallic ?? 0) > 0
          ? clamp(px.roughness, 0.04, 1)
          : wornRoughness(px.roughness, normalizedHeight);
      metallic[i] = clamp01(px.metallic ?? spec.metallic);
      alphaMask[i] = a > 0 ? 1 : 0;
    }
  }
  const normalDepthM =
    spec.reliefDepthM * (blocks.normalStrength / DEFAULT_ASHFOX_SETTINGS.blocks.normalStrength);
  const { ao, normals } = computeAoAndNormals(
    height,
    alphaMask,
    size,
    spec.aoStrength,
    normalDepthM,
  );
  for (let i = 0; i < count; i++) height[i] = height[i]! * spec.reliefDepthM;
  return {
    size,
    reliefDepthM: spec.reliefDepthM,
    rgba,
    height,
    ao,
    roughness,
    metallic,
    normals,
    alphaMask,
  };
};

type CachedStructureSurface = Omit<
  StructureProceduralSurface,
  'rgba' | 'alphaMask' | 'height' | 'ao' | 'roughness' | 'metallic' | 'normals'
> & {
  readonly rgba: ReadonlyUint8Array;
  readonly alphaMask: ReadonlyUint8Array;
  readonly height: ReadonlyFloat32Array;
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
  ao: publishReadonly(surface.ao),
  roughness: publishReadonly(surface.roughness),
  metallic: publishReadonly(surface.metallic),
  normals: publishReadonly(surface.normals),
});

const SURFACE_CACHE = new Map<string, CachedStructureSurface>();
const surfaceBoundary = readonlyCache(SURFACE_CACHE, (s) => [
  s.rgba,
  s.alphaMask,
  s.height,
  s.ao,
  s.roughness,
  s.metallic,
  s.normals,
]);
const MAX_SURFACE_CACHE = 512;

/** Cached canonical 128px procedural structure surface shared by atlas packing and LOD albedo. */
export const cachedProceduralStructureTile = (
  tileId: string,
  size: BlockTilePx = DEFAULT_ASHFOX_SETTINGS.blocks.tilePx,
  seed = 1,
): CachedStructureSurface => {
  const effSeed = isSeedInvariantStructureTile(tileId) ? 0 : seed;
  const key = `${tileId}|${size}|${effSeed}`;
  let hit = surfaceBoundary.get(key);
  if (!hit) {
    hit = publishSurface(synthesizeProceduralStructureTile(tileId, size, effSeed));
    if (SURFACE_CACHE.size < MAX_SURFACE_CACHE) surfaceBoundary.set(key, hit);
  }
  return hit;
};
