import {
  publishReadonly,
  readonlyByteCache,
  type ReadonlyUint8Array,
  type ReadonlyFloat32Array,
} from '../../../readonlyBuffer';
import {
  DEFAULT_ASHFOX_SETTINGS,
  type AshfoxBlockSettings,
  type BlockTilePx,
} from '../../../settings';
import { surfaceOf, type SurfaceCatalog } from '../../surface/surfaceLookup';
import { bakeSurfaceTexture } from '../../../textures/surface/kernel';
import { tileSurfaceNormals } from '../../../textures/surface/normals';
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

export const tileIdentity = (catalog: SurfaceCatalog, id: string) => {
  const { value, recipe } = surfaceOf(catalog, id);
  return JSON.stringify([value, recipe.value]);
};
export const bakeStructureTile = (
  catalog: SurfaceCatalog,
  tileId: string,
  size: BlockTilePx,
  blocks: AshfoxBlockSettings = DEFAULT_ASHFOX_SETTINGS.blocks,
): StructureProceduralSurface => {
  const { recipe, value } = surfaceOf(catalog, tileId);
  const tile = bakeSurfaceTexture(recipe.value, size);
  const { rgba, height, roughness } = tile;
  const alphaMask = new Uint8Array(size * size);
  for (let i = 0; i < height.length; i++) {
    alphaMask[i] = rgba[4 * i + 3]! > 0 ? 1 : 0;
    height[i] = height[i]! * (value.height ?? 1);
  }
  if (value.roughness !== undefined) roughness.fill(value.roughness);
  const normals = tileSurfaceNormals(
    tileId,
    new Map([[tileId, tile]]),
    blocks.normalStrength / DEFAULT_ASHFOX_SETTINGS.blocks.normalStrength,
  );
  return {
    size,
    rgba,
    height,
    roughness,
    alphaMask,
    normals,
    ao: tile.ao,
    reliefDepthM: tile.reliefDepthM,
    metallic: new Float32Array(height.length).fill(value.metallic ?? recipe.value.metallic),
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

const SURFACE_CACHE_BYTES = 64 * 1024 * 1024;
const surfaceBoundary = readonlyByteCache<CachedStructureSurface>(SURFACE_CACHE_BYTES, (s) => [
  s.rgba,
  s.alphaMask,
  s.height,
  s.ao,
  s.roughness,
  s.metallic,
  s.normals,
]);

/** Cached canonical 128px procedural structure surface shared by atlas packing and LOD albedo. */

export const cachedStructureTile = (
  catalog: SurfaceCatalog,
  tileId: string,
  size: BlockTilePx,
): CachedStructureSurface => {
  const key = size + '|' + tileIdentity(catalog, tileId);
  let hit = surfaceBoundary.get(key);
  if (!hit) {
    hit = publishSurface(bakeStructureTile(catalog, tileId, size));
    surfaceBoundary.set(key, hit);
  }
  return hit;
};
