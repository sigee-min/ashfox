import {
  compileWorldLifeModels,
  compileWorldSettlementStructures,
  type WorldImportSources,
} from '@ashfox/asset-build';
import type { WorldGltfBundle, WorldProduct } from '@ashfox/engine-core';
import { startPreparedWorldAssetServer, type WorldAssetServer } from './worldAssets';

/**
 * Serves the world GLB bundle the prepare worker already exported, plus settlement structure
 * GLBs and resident archetype `npcs/` sidecars from sealed sources, over loopback HTTP.
 * Reusing the prepared bundle keeps a render to one bundle build.
 */
export const startWorldAssetServer = async (
  world: WorldProduct,
  bundle: WorldGltfBundle,
  sources: WorldImportSources,
  allowedStructures?: ReadonlySet<string>,
): Promise<WorldAssetServer> => {
  const structureGlbs = compileWorldSettlementStructures(world, sources, allowedStructures);
  const npcs = await compileWorldLifeModels(world, sources);
  return startPreparedWorldAssetServer(bundle, structureGlbs, npcs);
};
