import {
  compileWorldLifeModels,
  compileWorldSettlementStructures,
  type WorldImportSources,
} from '@ashfox/asset-build';
import type { WorldGltfBundle, WorldProduct } from '@ashfox/engine-core';
import { mimeTypeForPath } from '@ashfox/internal-contracts';
import { startLoopbackServer } from '../shared/loopback';

interface WorldAssetServer {
  readonly manifestUrl: string;
  readonly structures: Readonly<Record<string, string>>;
  readonly close: () => Promise<void>;
}

/**
 * Serves the world GLB bundle the prepare worker already exported, plus settlement structure
 * GLBs and resident archetype `npcs/` sidecars, over loopback HTTP. Reusing the prepared bundle
 * keeps a render to one bundle build.
 */
export const startWorldAssetServer = async (
  world: WorldProduct,
  bundle: WorldGltfBundle,
  sources?: WorldImportSources,
  allowedStructures?: ReadonlySet<string>,
): Promise<WorldAssetServer> => {
  const files = new Map<string, Uint8Array>();
  files.set(bundle.manifestPath, Buffer.from(bundle.manifestJson, 'utf8'));
  files.set(bundle.horizonGlbPath, bundle.horizonGlbBytes);
  if (bundle.canopyGlbPath && bundle.canopyGlbBytes) {
    files.set(bundle.canopyGlbPath, bundle.canopyGlbBytes);
  }
  for (const tex of bundle.textures) files.set(tex.path, tex.bytes);
  for (const chunk of bundle.chunks) files.set(chunk.glbPath, chunk.glbBytes);

  const structureGlbs = compileWorldSettlementStructures(world, sources, allowedStructures);
  for (const [id, bytes] of structureGlbs) files.set(`structures/${id}.glb`, bytes);
  if (sources) {
    for (const npc of await compileWorldLifeModels(world, sources)) files.set(npc.path, npc.bytes);
  }

  const handle = await startLoopbackServer({
    requireCapability: true,
    onRequest: (_req, res, url, cors) => {
      const rawPath = url.pathname.replace(/^\/+/, '');
      const bytes = files.get(rawPath);
      if (!bytes) {
        res.writeHead(404, { ...cors, Connection: 'close' });
        res.end();
        return;
      }
      res.writeHead(200, {
        ...cors,
        Connection: 'close',
        'Content-Type': mimeTypeForPath(rawPath),
      });
      res.end(bytes);
    },
  });
  const structures: Record<string, string> = {};
  for (const id of structureGlbs.keys()) {
    structures[id] = `${handle.baseUrl}/structures/${id}.glb`;
  }
  return {
    manifestUrl: `${handle.baseUrl}/${bundle.manifestPath}`,
    structures,
    close: handle.close,
  };
};
