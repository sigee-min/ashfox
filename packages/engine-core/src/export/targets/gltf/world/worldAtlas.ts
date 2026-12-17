import type { WorldSurface } from '../../../../compiler/surface/surfaces';
import { bakeSurfaceTexture } from '../../../../textures/surface/kernel';

import {
  DEFAULT_ASHFOX_SETTINGS,
  resolveSettings,
  type AshfoxSettingsOverride,
} from '../../../../settings';
import { terrainAtlasSpec } from './worldAtlasSpec';
import { type TileSurface } from '../../../../textures/surface/normals';

import {
  encodeTerrainAtlasPngs,
  renderTerrainAtlasRaw,
  type TerrainPbrAtlas,
} from './worldAtlasCustom';

export const packSurfaceAtlas = (
  records: readonly WorldSurface[],
  settings?: AshfoxSettingsOverride,
): TerrainPbrAtlas => {
  const { blocks } = resolveSettings(settings);
  const spec = terrainAtlasSpec(blocks.tilePx, records.length);
  const surfaces = new Map<string, TileSurface>();
  const metallic = new Map<string, number>();
  const slots = records.map(({ recipe, value }) => {
    const tile = recipe.file + '#' + recipe.id;
    if (!surfaces.has(tile)) {
      surfaces.set(tile, bakeSurfaceTexture(recipe.value, blocks.tilePx));
      metallic.set(tile, recipe.value.metallic);
    }
    return { tile, albedo: 0, reliefDepthM: recipe.value.relief, properties: value };
  });
  const raw = renderTerrainAtlasRaw(
    spec,
    slots,
    [[1, 1, 1]],
    surfaces,
    metallic,
    blocks.normalStrength / DEFAULT_ASHFOX_SETTINGS.blocks.normalStrength,
  );
  return encodeTerrainAtlasPngs(spec, raw, 'disposable');
};
