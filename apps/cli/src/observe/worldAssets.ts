import type { WorldGltfBundle } from '@ashfox/engine-core';
import { worldChunkFile } from '@ashfox/engine-core/exports/worldSdk';
import { mimeTypeForPath } from '@ashfox/internal-contracts';
import { startLoopbackServer } from '../shared/loopback';

export interface WorldAssetServer {
  readonly manifestUrl: string;
  readonly structures: Readonly<Record<string, string>>;
  readonly close: () => Promise<void>;
}

const structureGlbPath = (id: string): string => `structures/${id}.glb`;

/** The single loopback serving adapter for prepared world assets and compiled sidecars. */
export const startPreparedWorldAssetServer = async (
  bundle: WorldGltfBundle,
  structureGlbs: ReadonlyMap<string, Uint8Array>,
  npcs: readonly { readonly path: string; readonly bytes: Uint8Array }[],
): Promise<WorldAssetServer> => {
  const files = new Map<string, Uint8Array>();
  files.set(bundle.manifestPath, Buffer.from(bundle.manifestJson, 'utf8'));
  files.set(bundle.horizonGlbPath, bundle.horizonGlbBytes);
  if (bundle.canopyGlbPath && bundle.canopyGlbBytes) {
    files.set(bundle.canopyGlbPath, bundle.canopyGlbBytes);
  }
  for (const tex of bundle.textures) files.set(tex.path, tex.bytes);
  for (const chunk of bundle.chunks) {
    files.set(chunk.glbPath, chunk.glbBytes);
    files.set(chunk.heightBinPath, chunk.heightBinBytes);
    files.set(chunk.navBinPath, chunk.navBinBytes);
    if (chunk.subBinPath && chunk.subBinBytes) {
      files.set(chunk.subBinPath, chunk.subBinBytes);
    }
    if (chunk.giBinPath !== undefined || chunk.giBinBytes !== undefined) {
      if (!chunk.giBinPath || !chunk.giBinBytes) {
        throw new Error(`Incomplete world GI sidecar for chunk (${chunk.cx}, ${chunk.cz})`);
      }
      const giPath = worldChunkFile(chunk.cx, chunk.cz, 'gi');
      if (chunk.giBinPath !== giPath) {
        throw new Error(
          `Invalid world GI path for chunk (${chunk.cx}, ${chunk.cz}): ${chunk.giBinPath}`,
        );
      }
      files.set(giPath, chunk.giBinBytes);
    }
  }

  for (const [id, bytes] of structureGlbs) files.set(structureGlbPath(id), bytes);
  for (const npc of npcs) files.set(npc.path, npc.bytes);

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
    structures[id] = `${handle.baseUrl}/${structureGlbPath(id)}`;
  }
  return {
    manifestUrl: `${handle.baseUrl}/${bundle.manifestPath}`,
    structures,
    close: handle.close,
  };
};
