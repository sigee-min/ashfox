import {
  DEFAULT_ASHFOX_SETTINGS,
  type AshfoxBlockSettings,
  type BlockTilePx,
} from '../../../settings';
import { surfaceOf, type SurfaceCatalog } from '../../surface/surfaceLookup';
import { bakeSurfaceTexture } from '../../../textures/surface/kernel';
import { tileSurfaceNormals } from '../../../textures/surface/normals';

export interface StructureProceduralSurface {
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
