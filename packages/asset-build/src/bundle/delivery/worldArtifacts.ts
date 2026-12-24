import {
  WORLD_TERRAIN_ARRAYS_FILE,
  validateTerrainArraysDescriptor,
} from '../../../../library/sdk/spec/worldDelivery';
import { decodeUtf8 } from '@ashfox/internal-contracts';
import { terrainArraysGenerationOf } from '../receipt';

/** Returns validated optional `terrain-arrays.json` coverage paths, or `[]` when absent. */
export const terrainArraysCoveragePaths = (
  files: ReadonlyMap<string, Uint8Array>,
): readonly string[] => {
  const raw = files.get(WORLD_TERRAIN_ARRAYS_FILE);
  if (!raw) return [];
  const desc = validateTerrainArraysDescriptor(JSON.parse(decodeUtf8(raw)));
  const expectedGen = terrainArraysGenerationOf({
    format: desc.format,
    version: desc.version,
    encoder: desc.encoder,
    profile: desc.profile,
    sourceCols: desc.sourceCols,
    sourceRows: desc.sourceRows,
    tilePx: desc.tilePx,
    layerCount: desc.layerCount,
    mipLevels: desc.mipLevels,
    layerMap: desc.layerMap,
    slots: desc.slots,
  });
  if (desc.generation !== expectedGen) {
    throw new Error(`Terrain arrays generation mismatch: ${desc.generation} !== ${expectedGen}`);
  }
  return [WORLD_TERRAIN_ARRAYS_FILE, ...desc.slots.map((s) => s.path)];
};
