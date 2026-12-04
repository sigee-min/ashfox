import * as fs from 'node:fs';
import * as http from 'node:http';
import * as path from 'node:path';
import type { DevViewerState } from '@ashfox/render-core';
import { renderDevViewerHtml } from './viewer';

export interface DevAssetUpdateEvent {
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

type Headers = Readonly<Record<string, string>>;

const LOOPBACK_HOSTNAMES: ReadonlySet<string> = new Set(['127.0.0.1', 'localhost', '[::1]']);
const LOOPBACK_ORIGIN_RE = /^http:\/\/(127\.0\.0\.1|localhost|\[::1\])(?::\d{1,5})?$/;

/**
 * The dev server only answers its own loopback authority (DNS-rebinding guard) and only
 * grants CORS to loopback pages, such as a local game using the hot-reload SDK; any other
 * website is refused instead of reading unreleased outputs.
 */
const isOwnHost = (host: string | undefined, port: number): boolean => {
  if (!host) return false;
  const sep = host.lastIndexOf(':');
  return (
    sep > 0 && host.slice(sep + 1) === String(port) && LOOPBACK_HOSTNAMES.has(host.slice(0, sep))
  );
};

const corsHeadersFor = (origin: string | undefined): Headers | null => {
  if (origin === undefined) return {};
  if (!LOOPBACK_ORIGIN_RE.test(origin)) return null;
  return {
    'access-control-allow-origin': origin,
    'access-control-allow-methods': 'GET, HEAD, POST, OPTIONS',
    'access-control-allow-headers': 'Content-Type',
    vary: 'Origin',
  };
};

const MIME_BY_EXT: Readonly<Record<string, string>> = {
  '.glb': 'model/gltf-binary',
  '.gltf': 'model/gltf+json; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.wav': 'audio/wav',
  '.ogg': 'audio/ogg',
  '.zip': 'application/zip',
  '.ts': 'text/typescript; charset=utf-8',
  '.cs': 'text/plain; charset=utf-8',
  '.gd': 'text/plain; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
};

const mimeTypeForPath = (filePath: string): string =>
  MIME_BY_EXT[path.extname(filePath).toLowerCase()] ?? 'application/octet-stream';

const responseCors = new WeakMap<http.ServerResponse, Headers>();
const corsOf = (res: http.ServerResponse): Headers => responseCors.get(res) ?? {};

const sendJson = (res: http.ServerResponse, status: number, body: unknown): void => {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    ...corsOf(res),
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
  });
  res.end(payload);
};

const handleInspectRequest = (url: URL, state: DevViewerState, res: http.ServerResponse): void => {
  const symbol = url.searchParams.get('symbol');
  const id = url.searchParams.get('id');
  if (!symbol && !id) {
    sendJson(res, 200, { revision: state.revision, entry: state.entry, refs: state.inspectRefs });
    return;
  }
  const match = state.inspectRefs.find(
    (ref) => (symbol && ref.symbol === symbol) || (id && ref.id === id),
  );
  if (!match) {
    sendJson(res, 404, { ok: false, message: 'Inspect reference not found' });
    return;
  }
  sendJson(res, 200, { revision: state.revision, entry: state.entry, ref: match });
};

const decodeDistRelPath = (pathname: string): string | null => {
  const raw = pathname.slice('/dist/'.length);
  if (!raw) return null;
  let decoded: string;
  try {
    decoded = decodeURIComponent(raw);
  } catch {
    return null;
  }
  const normalized = path.posix.normalize(decoded.replaceAll('\\', '/'));
  if (
    !normalized ||
    normalized === '.' ||
    normalized.startsWith('/') ||
    normalized.includes('..')
  ) {
    return null;
  }
  if (normalized.includes('\0')) return null;
  return normalized;
};

const readDiskDistFile = (distRoot: string, relPath: string): Uint8Array | null => {
  if (!fs.existsSync(distRoot)) return null;
  try {
    const realRoot = fs.realpathSync(distRoot);
    const candidate = path.resolve(realRoot, relPath);
    if (!fs.existsSync(candidate)) return null;
    const realTarget = fs.realpathSync(candidate);
    if (realTarget !== realRoot && !realTarget.startsWith(`${realRoot}${path.sep}`)) return null;
    const stat = fs.statSync(realTarget);
    if (!stat.isFile()) return null;
    return fs.readFileSync(realTarget);
  } catch {
    return null;
  }
};

const handleDistRequest = (
  req: http.IncomingMessage,
  res: http.ServerResponse,
  pathname: string,
  distFiles: ReadonlyMap<string, Uint8Array>,
  distRoot?: string,
): void => {
  const relPath = decodeDistRelPath(pathname);
  if (!relPath) {
    sendJson(res, 404, { ok: false, message: 'Invalid dist path' });
    return;
  }
  const bytes = distFiles.get(relPath) ?? (distRoot ? readDiskDistFile(distRoot, relPath) : null);
  if (!bytes) {
    sendJson(res, 404, { ok: false, message: `Not found: /dist/${relPath}` });
    return;
  }
  res.writeHead(200, {
    ...corsOf(res),
    'content-type': mimeTypeForPath(relPath),
    'content-length': String(bytes.byteLength),
    'cache-control': 'no-store',
  });
  if (req.method === 'HEAD') {
    res.end();
    return;
  }
  res.end(Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength));
};

/** Selects the previewed entry; the session validates the id and rebuilds. */
type DevSelectHandler = (entryId: string) => boolean;

const handleSelectRequest = (
  req: http.IncomingMessage,
  url: URL,
  res: http.ServerResponse,
  onSelect: DevSelectHandler | undefined,
): void => {
  if (req.method !== 'POST') return sendJson(res, 405, { ok: false, message: 'POST required' });
  const entry = url.searchParams.get('entry');
  if (!entry || !onSelect || !onSelect(entry))
    return sendJson(res, 404, { ok: false, message: `Unknown entry: ${entry ?? ''}` });
  sendJson(res, 202, { ok: true, entry });
};

const handleLatestEventRequest = (
  res: http.ServerResponse,
  latestEvent: DevAssetUpdateEvent | null,
): void => {
  if (!latestEvent) {
    sendJson(res, 404, { ok: false, message: 'No successful asset build yet' });
    return;
  }
  sendJson(res, 200, latestEvent);
};

const handleEventsRequest = (
  req: http.IncomingMessage,
  res: http.ServerResponse,
  revision: number,
  sseClients: Set<http.ServerResponse>,
): void => {
  res.writeHead(200, {
    ...corsOf(res),
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-cache',
    connection: 'keep-alive',
  });
  res.write(`data: ${JSON.stringify({ kind: 'ready', revision })}\n\n`);
  sseClients.add(res);
  req.on('close', () => sseClients.delete(res));
};

const createRequestHandler =
  (
    html: string,
    getSnapshot: () => {
      readonly state: DevViewerState;
      readonly distFiles: ReadonlyMap<string, Uint8Array>;
      readonly latestEvent: DevAssetUpdateEvent | null;
    },
    sseClients: Set<http.ServerResponse>,
    getPort: () => number,
    distRoot?: string,
    onSelect?: DevSelectHandler,
  ): http.RequestListener =>
  (req, res) => {
    const cors = corsHeadersFor(req.headers.origin);
    if (!isOwnHost(req.headers.host, getPort()) || cors === null) {
      res.writeHead(403, { 'content-type': 'text/plain; charset=utf-8' });
      res.end('Forbidden');
      return;
    }
    responseCors.set(res, cors);
    if (req.method === 'OPTIONS') {
      res.writeHead(204, cors);
      res.end();
      return;
    }
    const reqUrl = new URL(req.url ?? '/', 'http://127.0.0.1');
    const { state, distFiles, latestEvent } = getSnapshot();
    const routes: Readonly<Record<string, () => void>> = {
      '/': () => {
        res.writeHead(200, {
          'content-type': 'text/html; charset=utf-8',
          'cache-control': 'no-store',
        });
        res.end(html);
      },
      '/api/state': () => sendJson(res, 200, state),
      '/api/inspect': () => handleInspectRequest(reqUrl, state, res),
      '/api/select': () => handleSelectRequest(req, reqUrl, res, onSelect),
      '/events/latest.json': () => handleLatestEventRequest(res, latestEvent),
      '/events': () => handleEventsRequest(req, res, state.revision, sseClients),
    };
    if (Object.hasOwn(routes, reqUrl.pathname)) return routes[reqUrl.pathname]!();
    if (reqUrl.pathname.startsWith('/dist/')) {
      handleDistRequest(req, res, reqUrl.pathname, distFiles, distRoot);
      return;
    }
    res.writeHead(404, cors);
    res.end('Not found');
  };

const fallbackAssetEvent = (state: DevViewerState): DevAssetUpdateEvent => ({
  type: 'asset_updated',
  assetId: state.entry,
  kind: state.kind,
  url: '/api/state',
  hash: `rev-${state.revision}`,
  timestamp: Date.now(),
});

export const startDevServer = async (
  requestedPort: number,
  initial: DevServerPayload,
  distRoot?: string,
  onSelect?: DevSelectHandler,
): Promise<DevServerHandle> => {
  let state = initial.state;
  let distFiles = initial.distFiles;
  let latestEvent: DevAssetUpdateEvent | null =
    initial.assetUpdate ?? (initial.state.ok ? fallbackAssetEvent(initial.state) : null);
  const sseClients = new Set<http.ServerResponse>();
  let boundPort = requestedPort;
  const server = http.createServer(
    createRequestHandler(
      renderDevViewerHtml(),
      () => ({ state, distFiles, latestEvent }),
      sseClients,
      () => boundPort,
      distRoot,
      onSelect,
    ),
  );
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(requestedPort, '127.0.0.1', () => {
      server.off('error', reject);
      resolve();
    });
  });
  const addr = server.address();
  const port = typeof addr === 'object' && addr ? addr.port : requestedPort;
  boundPort = port;
  return {
    port,
    url: `http://127.0.0.1:${port}`,
    setState: (next) => {
      state = next.state;
      distFiles = next.distFiles;
      if (next.assetUpdate) latestEvent = next.assetUpdate;
      const updateMsg = `data: ${JSON.stringify({ kind: 'update', revision: next.state.revision })}\n\n`;
      const assetMsg = next.assetUpdate ? `data: ${JSON.stringify(next.assetUpdate)}\n\n` : '';
      const msg = updateMsg + assetMsg;
      for (const client of sseClients) client.write(msg);
    },
    close: async () => {
      for (const client of sseClients) client.end();
      sseClients.clear();
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
};
