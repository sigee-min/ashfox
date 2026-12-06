import * as http from 'node:http';

export type LoopbackHeaders = Readonly<Record<string, string>>;
type LoopbackCorsMode = 'loopback' | 'opaque';

interface LoopbackServerOptions {
  readonly requestedPort?: number;
  readonly corsMode?: LoopbackCorsMode;
  readonly onRequest: (
    req: http.IncomingMessage,
    res: http.ServerResponse,
    url: URL,
    cors: LoopbackHeaders,
  ) => void;
  readonly onBeforeClose?: () => void;
}

interface LoopbackServerHandle {
  readonly port: number;
  readonly baseUrl: string;
  readonly close: () => Promise<void>;
}

const LOOPBACK_HOSTNAMES: ReadonlySet<string> = new Set(['127.0.0.1', 'localhost', '[::1]']);
const LOOPBACK_ORIGIN_RE = /^http:\/\/(127\.0\.0\.1|localhost|\[::1\])(?::\d{1,5})?$/;

const isOwnHost = (host: string | undefined, port: number): boolean => {
  if (!host) return false;
  const sep = host.lastIndexOf(':');
  return (
    sep > 0 && host.slice(sep + 1) === String(port) && LOOPBACK_HOSTNAMES.has(host.slice(0, sep))
  );
};

const corsHeadersFor = (
  origin: string | undefined,
  mode: LoopbackCorsMode,
): LoopbackHeaders | null => {
  if (origin === undefined) return mode === 'opaque' ? { 'access-control-allow-origin': '*' } : {};
  if (mode === 'opaque' && origin === 'null') return { 'access-control-allow-origin': '*' };
  if (!LOOPBACK_ORIGIN_RE.test(origin)) return null;
  return {
    'access-control-allow-origin': origin,
    'access-control-allow-methods': 'GET, HEAD, POST, OPTIONS',
    'access-control-allow-headers': 'Content-Type',
    vary: 'Origin',
  };
};

const bindLoopbackServer = (server: http.Server, requestedPort: number): Promise<number> =>
  new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(requestedPort, '127.0.0.1', () => {
      server.off('error', reject);
      const addr = server.address();
      if (!addr || typeof addr === 'string') {
        server.close();
        reject(new Error('Failed to bind loopback HTTP server'));
        return;
      }
      resolve(addr.port);
    });
  });

/**
 * Starts a loopback-only HTTP server with DNS-rebinding Host validation and CORS guarding.
 */
export const startLoopbackServer = async ({
  requestedPort = 0,
  corsMode = 'loopback',
  onRequest,
  onBeforeClose,
}: LoopbackServerOptions): Promise<LoopbackServerHandle> => {
  let boundPort = requestedPort;
  const server = http.createServer((req, res) => {
    const cors = corsHeadersFor(req.headers.origin, corsMode);
    if (!isOwnHost(req.headers.host, boundPort) || cors === null) {
      res.writeHead(403, { 'content-type': 'text/plain; charset=utf-8' });
      res.end('Forbidden');
      return;
    }
    if (req.method === 'OPTIONS') {
      res.writeHead(204, cors);
      res.end();
      return;
    }
    const reqUrl = new URL(req.url ?? '/', 'http://127.0.0.1');
    onRequest(req, res, reqUrl, cors);
  });
  boundPort = await bindLoopbackServer(server, requestedPort);
  return {
    port: boundPort,
    baseUrl: `http://127.0.0.1:${boundPort}`,
    close: async () => {
      onBeforeClose?.();
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
};
