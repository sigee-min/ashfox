import type { Vec3 } from '../../../model/identity';
import { DEFAULT_ASHFOX_SETTINGS } from '../../../settings';
import { SRGB_BYTE_TO_LINEAR, linearChannelToSrgb } from '../../../textures/colorSpace';
import type { SurfaceCatalog } from '../../surface/surfaceLookup';
import { cachedStructureTile, tileIdentity } from '../mesh/tile';
import type { PlayableCollider } from '../contract';
import { surfaceIndex } from '../../surface/surfaceLookup';
export type SurfaceMaterial = PlayableCollider['material'];
export const knownTileIds = (catalog: SurfaceCatalog) =>
  catalog.surfaces.flatMap((r) => (r.value.finish ? r.value.tiles : []));
export const isKnownTile = (catalog: SurfaceCatalog, tile: string) =>
  !!surfaceIndex(catalog).get(tile)?.value.finish;
export const tileSemantics = (catalog: SurfaceCatalog, tile: string) => {
  const value = surfaceIndex(catalog).get(tile)?.value;
  if (!value?.finish || !value.contact || !value.relief_pattern)
    throw new Error('Structure tile "' + tile + '" has no semantics entry.');
  return { pbr: value.finish, material: value.contact, normal: value.relief_pattern };
};
const ALBEDO_CACHE = new Map<string, Vec3 | null>();

/**
 * The one per-tile albedo: the 128px procedural tile averaged over its covered texels in
 * linear RGB the way GPU minification does, returned as sRGB [0..1]. Null when no opaque texel.
 */
export const tileMeanSrgb = (tileId: string, catalog: SurfaceCatalog): Vec3 | null => {
  const capacity = surfaceIndex(catalog).size;
  const key = tileIdentity(catalog, tileId);
  const cached = ALBEDO_CACHE.get(key);
  if (cached !== undefined) {
    ALBEDO_CACHE.delete(key);
    ALBEDO_CACHE.set(key, cached);
    return cached;
  }
  const surf = cachedStructureTile(catalog, tileId, DEFAULT_ASHFOX_SETTINGS.blocks.tilePx);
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
