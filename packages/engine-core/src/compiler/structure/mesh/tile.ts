import {
  publishReadonly,
  readonlyByteCache,
  type ReadonlyUint8Array,
  type ReadonlyFloat32Array,
} from '../../../readonlyBuffer';
import { type BlockTilePx } from '../../../settings';
import { surfaceOf, type SurfaceCatalog } from '../../surface/surfaceLookup';
import { type StructureProceduralSurface, bakeStructureTile } from './tileBake';

export const tileIdentity = (catalog: SurfaceCatalog, id: string) => {
  const { value, recipe } = surfaceOf(catalog, id);
  return JSON.stringify([value, recipe.value]);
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
