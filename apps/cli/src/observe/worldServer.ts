import { compileWorldLifeModels, type WorldImportSources } from '@ashfox/asset-build';
import { compileWorldSettlementStructureParts } from '@ashfox/asset-build/entries/world';
import type { WorldGltfBundle, WorldProduct } from '@ashfox/engine-core';
import { startPreparedWorldAssetServer, type WorldAssetServer } from './worldAssets';

/**
 * Serves the world GLB bundle the prepare worker already exported, plus keyed exterior
 * `structures/` and optional `interiors/` GLBs and resident archetype `npcs/` sidecars from
 * sealed sources, over loopback HTTP. Reusing the prepared bundle keeps a render to one build.
 */
export const startWorldAssetServer = async (
  world: WorldProduct,
  bundle: WorldGltfBundle,
  sources: WorldImportSources,
  allowedStructures?: ReadonlySet<string>,
): Promise<WorldAssetServer> => {
  const parts = await compileWorldSettlementStructureParts(world, sources, allowedStructures);
  const npcs = await compileWorldLifeModels(world, sources);
  const interiorSidecars = [...parts.interior].map(([id, bytes]) => ({
    path: `interiors/${id}.glb`,
    bytes,
  }));
  const server = await startPreparedWorldAssetServer(bundle, parts.exterior, [
    ...npcs,
    ...interiorSidecars,
  ]);
  const baseUrl = server.manifestUrl.slice(0, -bundle.manifestPath.length - 1);
  const structures: Record<string, string> = {};
  for (const id of parts.exterior.keys()) {
    structures[id] =
      `${baseUrl}/${parts.interior.has(id) ? `interiors/${id}.glb` : `structures/${id}.glb`}`;
  }
  return { ...server, structures };
};
