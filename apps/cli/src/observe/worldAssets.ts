/** Serves one published world generation over loopback HTTP, as a host of a built world does. */
import { threeTranscoderFiles } from '@ashfox/asset-build';
import { mimeTypeForPath } from '@ashfox/internal-contracts';
import type { WorldObservationPayload } from '@ashfox/render-core/observation/contract';
import { startLoopbackServer } from '../shared/loopback';

export interface WorldAssetServer {
  /** An empty page on the same origin, to observe the world from. */
  readonly pageUrl: string;
  /** `current.json`, the entry a runtime loads a world by. */
  readonly manifestUrl: string;
  readonly transcoder: WorldObservationPayload['transcoder'];
  readonly close: () => Promise<void>;
}

export const startWorldAssetServer = async (
  files: ReadonlyMap<string, Uint8Array>,
): Promise<WorldAssetServer> => {
  const served = new Map(files);
  for (const { fileName, content } of threeTranscoderFiles()) {
    served.set(fileName, Buffer.from(content));
  }
  const handle = await startLoopbackServer({
    requireCapability: true,
    onRequest: (_req, res, url, cors) => {
      const rawPath = url.pathname.replace(/^\/+/, '');
      const bytes = rawPath ? served.get(rawPath) : Buffer.from('<!doctype html>');
      if (!bytes) {
        res.writeHead(404, { ...cors, Connection: 'close' });
        res.end();
        return;
      }
      res.writeHead(200, {
        ...cors,
        Connection: 'close',
        'Content-Type': rawPath ? mimeTypeForPath(rawPath) : 'text/html',
      });
      res.end(bytes);
    },
  });
  const { baseUrl, close } = handle;
  return {
    pageUrl: `${baseUrl}/`,
    manifestUrl: `${baseUrl}/current.json`,
    transcoder: {
      jsUrl: `${baseUrl}/basis_transcoder.js`,
      wasmUrl: `${baseUrl}/basis_transcoder.wasm`,
    },
    close,
  };
};
