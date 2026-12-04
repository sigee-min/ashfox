import * as http from 'node:http';
import { buildWorldGltfBundle, type WorldProduct } from '@ashfox/engine-core';

interface WorldAssetServer {
  readonly manifestUrl: string;
  readonly close: () => Promise<void>;
}

const contentTypeFor = (relPath: string): string => {
  if (relPath.endsWith('.glb')) return 'model/gltf-binary';
  if (relPath.endsWith('.json')) return 'application/json; charset=utf-8';
  if (relPath.endsWith('.png')) return 'image/png';
  return 'application/octet-stream';
};

/** Serves a compiled world GLB bundle on ephemeral loopback HTTP for headless WebGL capture. */
export const startWorldAssetServer = async (world: WorldProduct): Promise<WorldAssetServer> => {
  const bundle = buildWorldGltfBundle(world);
  const files = new Map<string, Uint8Array>();
  files.set(bundle.manifestPath, Buffer.from(bundle.manifestJson, 'utf8'));
  files.set(bundle.horizonGlbPath, bundle.horizonGlbBytes);
  if (bundle.canopyGlbPath && bundle.canopyGlbBytes) {
    files.set(bundle.canopyGlbPath, bundle.canopyGlbBytes);
  }
  for (const tex of bundle.textures) {
    files.set(tex.path, tex.bytes);
  }
  for (const chunk of bundle.chunks) {
    files.set(chunk.glbPath, chunk.glbBytes);
  }

  const server = http.createServer((req, res) => {
    const rawPath = (req.url ?? '/').split('?')[0]!.replace(/^\/+/, '');
    const bytes = files.get(rawPath);
    res.setHeader('Access-Control-Allow-Origin', '*');
    if (!bytes) {
      res.writeHead(404);
      res.end();
      return;
    }
    res.writeHead(200, { 'Content-Type': contentTypeFor(rawPath) });
    res.end(bytes);
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') {
    server.close();
    throw new Error('Failed to bind ephemeral world capture server');
  }
  const manifestUrl = `http://127.0.0.1:${address.port}/${bundle.manifestPath}`;
  return {
    manifestUrl,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
      }),
  };
};
