import * as fs from 'node:fs';
import * as http from 'node:http';
import * as path from 'node:path';
import { encodeTransportJson, mimeTypeForPath } from '@ashfox/internal-contracts';
import type { DevViewerState } from '@ashfox/render-core';
import { startLoopbackServer, type LoopbackHeaders } from '../shared/loopback';

declare const ASHFOX_DEV_VIEWER_BUNDLE: string;

interface DevAssetUpdateEvent {
  readonly type: 'asset_updated';
  readonly assetId: string;
  readonly kind: DevViewerState['kind'];
  readonly url: string;
  readonly hash: string;
  readonly timestamp: number;
}

export interface DevServerPayload {
  readonly state: DevViewerState;
  readonly distFiles: ReadonlyMap<string, Uint8Array>;
  readonly assetUpdate?: DevAssetUpdateEvent;
}

export interface DevServerHandle {
  readonly port: number;
  readonly url: string;
  readonly setState: (next: DevServerPayload) => void;
  readonly close: () => Promise<void>;
}

const sendJson = (
  res: http.ServerResponse,
  cors: LoopbackHeaders,
  status: number,
  body: unknown,
  encoded?: string,
): void => {
  res.writeHead(status, {
    ...cors,
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
  });
  res.end(encoded ?? encodeTransportJson(body));
};

const readDiskDistFile = (distRoot: string, relPath: string): Uint8Array | null => {
  if (!fs.existsSync(distRoot)) return null;
  try {
    const realRoot = fs.realpathSync(distRoot);
    const candidate = path.resolve(realRoot, relPath);
    if (!fs.existsSync(candidate)) return null;
    const realTarget = fs.realpathSync(candidate);
    if (realTarget !== realRoot && !realTarget.startsWith(`${realRoot}${path.sep}`)) return null;
    return fs.statSync(realTarget).isFile() ? fs.readFileSync(realTarget) : null;
  } catch {
    return null;
  }
};

const handleDistRequest = (
  req: http.IncomingMessage,
  res: http.ServerResponse,
  cors: LoopbackHeaders,
  pathname: string,
  distFiles: ReadonlyMap<string, Uint8Array>,
  distRoot?: string,
): void => {
  const raw = pathname.slice('/dist/'.length);
  let relPath: string | null = null;
  if (raw) {
    try {
      const normalized = path.posix.normalize(decodeURIComponent(raw).replaceAll('\\', '/'));
      if (
        normalized &&
        normalized !== '.' &&
        !normalized.startsWith('/') &&
        !normalized.includes('..') &&
        !normalized.includes('\0')
      )
        relPath = normalized;
    } catch {
      relPath = null;
    }
  }
  if (!relPath) return sendJson(res, cors, 404, { ok: false, message: 'Invalid dist path' });
  const bytes = distFiles.get(relPath) ?? (distRoot ? readDiskDistFile(distRoot, relPath) : null);
  if (!bytes)
    return sendJson(res, cors, 404, { ok: false, message: `Not found: /dist/${relPath}` });
  res.writeHead(200, {
    ...cors,
    'content-type': mimeTypeForPath(relPath),
    'content-length': String(bytes.byteLength),
    'cache-control': 'no-store',
  });
  if (req.method === 'HEAD') return void res.end();
  res.end(Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength));
};

export const startDevServer = async (
  requestedPort: number,
  initial: DevServerPayload,
  distRoot?: string,
  onSelect?: (entryId: string) => boolean,
): Promise<DevServerHandle> => {
  let state = initial.state;
  let encodedState: string | undefined;
  let distFiles = initial.distFiles;
  let latestEvent: DevAssetUpdateEvent | null = initial.assetUpdate ?? null;
  const sseClients = new Set<http.ServerResponse>();
  const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>Ashfox Dev</title>
</head>
<body>
<script>${ASHFOX_DEV_VIEWER_BUNDLE}</script>
</body>
</html>`;

  const handle = await startLoopbackServer({
    requestedPort,
    onBeforeClose: () => {
      for (const client of sseClients) client.end();
      sseClients.clear();
    },
    onRequest: (req, res, reqUrl, cors) => {
      switch (reqUrl.pathname) {
        case '/':
          res.writeHead(200, {
            'content-type': 'text/html; charset=utf-8',
            'cache-control': 'no-store',
          });
          return void res.end(html);
        case '/api/state':
          return sendJson(res, cors, 200, null, (encodedState ??= encodeTransportJson(state)));
        case '/api/inspect': {
          const symbol = reqUrl.searchParams.get('symbol');
          const id = reqUrl.searchParams.get('id');
          if (!symbol && !id)
            return sendJson(res, cors, 200, {
              revision: state.revision,
              entry: state.entry,
              refs: state.inspectRefs,
            });
          const match = state.inspectRefs.find(
            (ref) => (symbol && ref.symbol === symbol) || (id && ref.id === id),
          );
          return match
            ? sendJson(res, cors, 200, { revision: state.revision, entry: state.entry, ref: match })
            : sendJson(res, cors, 404, { ok: false, message: 'Inspect reference not found' });
        }
        case '/api/select': {
          if (req.method !== 'POST')
            return sendJson(res, cors, 405, { ok: false, message: 'POST required' });
          const entry = reqUrl.searchParams.get('entry');
          return entry && onSelect?.(entry)
            ? sendJson(res, cors, 202, { ok: true, entry })
            : sendJson(res, cors, 404, { ok: false, message: `Unknown entry: ${entry ?? ''}` });
        }
        case '/events/latest.json':
          return latestEvent
            ? sendJson(res, cors, 200, latestEvent)
            : sendJson(res, cors, 404, { ok: false, message: 'No successful asset build yet' });
        case '/events':
          res.writeHead(200, {
            ...cors,
            'content-type': 'text/event-stream; charset=utf-8',
            'cache-control': 'no-cache',
            connection: 'keep-alive',
          });
          res.write(`data: ${JSON.stringify({ kind: 'ready', revision: state.revision })}\n\n`);
          sseClients.add(res);
          return void req.on('close', () => sseClients.delete(res));
      }
      if (reqUrl.pathname.startsWith('/dist/')) {
        return handleDistRequest(req, res, cors, reqUrl.pathname, distFiles, distRoot);
      }
      res.writeHead(404, cors);
      res.end('Not found');
    },
  });
  return {
    port: handle.port,
    url: handle.baseUrl,
    setState: (next) => {
      state = next.state;
      encodedState = undefined;
      distFiles = next.distFiles;
      if (next.assetUpdate) latestEvent = next.assetUpdate;
      const updateMsg = `data: ${JSON.stringify({ kind: 'update', revision: next.state.revision })}\n\n`;
      const assetMsg = next.assetUpdate ? `data: ${JSON.stringify(next.assetUpdate)}\n\n` : '';
      for (const client of sseClients) client.write(updateMsg + assetMsg);
    },
    close: handle.close,
  };
};
