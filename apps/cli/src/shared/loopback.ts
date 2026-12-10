import * as crypto from 'node:crypto';
import * as http from 'node:http';

export type LoopbackHeaders = Readonly<Record<string, string>>;

interface LoopbackServerOptions {
  readonly requestedPort?: number;
  readonly requireCapability?: boolean;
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
const CAPABILITY_BYTES = 24;

const isOwnHost = (host: string | undefined, port: number): boolean => {
  if (!host) return false;
  const sep = host.lastIndexOf(':');
  return (
    sep > 0 && host.slice(sep + 1) === String(port) && LOOPBACK_HOSTNAMES.has(host.slice(0, sep))
  );
};

const parseRequestUrl = (rawUrl: string | undefined): URL | null => {
  try {
    const parsed = new URL(rawUrl ?? '/', 'http://127.0.0.1');
    return parsed.origin === 'http://127.0.0.1' ? parsed : null;
  } catch {
    return null;
  }
};

const tokensMatch = (candidate: string, expected: string): boolean => {
  const left = Buffer.from(candidate, 'utf8');
  const right = Buffer.from(expected, 'utf8');
  return left.length === right.length && crypto.timingSafeEqual(left, right);
};

const stripCapabilityPrefix = (url: URL, token: string): URL | null => {
  const sep = url.pathname.indexOf('/', 1);
  if (sep <= 1 || !tokensMatch(url.pathname.slice(1, sep), token)) return null;
  const stripped = new URL(url.href);
  stripped.pathname = url.pathname.slice(sep);
  return stripped;
};

const corsHeadersFor = (
  origin: string | undefined,
  hasValidCapability: boolean,
): LoopbackHeaders | null => {
  if (origin === undefined) return {};
  if (origin === 'null') {
    if (!hasValidCapability) return null;
    return {
      'access-control-allow-origin': 'null',
      'access-control-allow-methods': 'GET, HEAD, OPTIONS',
      vary: 'Origin',
    };
  }
  if (!LOOPBACK_ORIGIN_RE.test(origin)) return null;
  return {
    'access-control-allow-origin': origin,
    'access-control-allow-methods': 'GET, HEAD, POST, OPTIONS',
    'access-control-allow-headers': 'Content-Type',
    vary: 'Origin',
  };
};

const sendForbidden = (res: http.ServerResponse): void => {
  res.writeHead(403, { 'content-type': 'text/plain; charset=utf-8' });
  res.end('Forbidden');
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
 * Starts a loopback-only HTTP server with DNS-rebinding Host validation, optional per-session
 * capability path guarding, and CORS enforcement.
 */
export const startLoopbackServer = async ({
  requestedPort = 0,
  requireCapability = false,
  onRequest,
  onBeforeClose,
}: LoopbackServerOptions): Promise<LoopbackServerHandle> => {
  let boundPort = requestedPort;
  const capabilityToken = requireCapability
    ? crypto.randomBytes(CAPABILITY_BYTES).toString('hex')
    : undefined;
  const server = http.createServer((req, res) => {
    const reqUrl = parseRequestUrl(req.url);
    if (!isOwnHost(req.headers.host, boundPort) || reqUrl === null) {
      sendForbidden(res);
      return;
    }
    const authorizedUrl = capabilityToken ? stripCapabilityPrefix(reqUrl, capabilityToken) : reqUrl;
    if (authorizedUrl === null) {
      sendForbidden(res);
      return;
    }
    const cors = corsHeadersFor(req.headers.origin, capabilityToken !== undefined);
    if (cors === null) {
      sendForbidden(res);
      return;
    }
    if (req.method === 'OPTIONS') {
      res.writeHead(204, cors);
      res.end();
      return;
    }
    onRequest(req, res, authorizedUrl, cors);
  });
  boundPort = await bindLoopbackServer(server, requestedPort);
  const baseUrl = capabilityToken
    ? `http://127.0.0.1:${boundPort}/${capabilityToken}`
    : `http://127.0.0.1:${boundPort}`;
  return {
    port: boundPort,
    baseUrl,
    close: async () => {
      onBeforeClose?.();
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
};
