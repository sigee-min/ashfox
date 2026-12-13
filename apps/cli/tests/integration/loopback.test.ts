import assert from 'node:assert/strict';
import * as http from 'node:http';
import { startLoopbackServer } from '../../src/shared/loopback';

interface RawResponse {
  readonly status: number;
  readonly acao: string | undefined;
  readonly vary: string | undefined;
  readonly body: string;
}

const rawRequest = (
  port: number,
  reqPath: string,
  headers: Readonly<Record<string, string>> = {},
  method = 'GET',
): Promise<RawResponse> =>
  new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: reqPath, method, headers }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (chunk: Buffer) => chunks.push(chunk));
      res.on('end', () => {
        const acao = res.headers['access-control-allow-origin'];
        const vary = res.headers.vary;
        resolve({
          status: res.statusCode ?? 0,
          acao: typeof acao === 'string' ? acao : undefined,
          vary: typeof vary === 'string' ? vary : undefined,
          body: Buffer.concat(chunks).toString('utf8'),
        });
      });
    });
    req.on('error', reject);
    req.end();
  });

const testDefaultLoopbackGuard = async (): Promise<void> => {
  const handle = await startLoopbackServer({
    onRequest: (_req, res, url, cors) => {
      res.writeHead(200, { ...cors, 'content-type': 'text/plain; charset=utf-8' });
      res.end(url.pathname);
    },
  });
  try {
    assert.equal(handle.baseUrl, `http://127.0.0.1:${handle.port}`);

    const noOrigin = await rawRequest(handle.port, '/hello');
    assert.equal(noOrigin.status, 200);
    assert.equal(noOrigin.acao, undefined);
    assert.equal(noOrigin.body, '/hello');

    const loopbackOrigin = 'http://localhost:5173';
    const loopbackRes = await rawRequest(handle.port, '/hello', { origin: loopbackOrigin });
    assert.equal(loopbackRes.status, 200);
    assert.equal(loopbackRes.acao, loopbackOrigin);
    assert.equal(loopbackRes.vary, 'Origin');

    const nullOrigin = await rawRequest(handle.port, '/hello', { origin: 'null' });
    assert.equal(nullOrigin.status, 403);
    assert.equal(nullOrigin.acao, undefined);

    const evilOrigin = await rawRequest(handle.port, '/hello', { origin: 'https://evil.example' });
    assert.equal(evilOrigin.status, 403);
    assert.equal(evilOrigin.acao, undefined);

    const evilHost = await rawRequest(handle.port, '/hello', {
      host: `evil.example:${handle.port}`,
    });
    assert.equal(evilHost.status, 403);
    assert.equal(evilHost.acao, undefined);
  } finally {
    await handle.close();
  }
};

const assertCapabilityDenials = async (port: number, tokenPrefix: string): Promise<void> => {
  for (const badPath of [
    '/world.world.json',
    '/000000000000000000000000000000000000000000000000/world.world.json',
    `${tokenPrefix}/../world.world.json`,
    '/chunks/c_0_0.glb',
    '/structures/kiln_hall.glb',
  ]) {
    const nullRes = await rawRequest(port, badPath, { origin: 'null' });
    assert.equal(nullRes.status, 403, `expected 403 for Origin: null on ${badPath}`);
    assert.equal(nullRes.acao, undefined);

    const missingOriginRes = await rawRequest(port, badPath);
    assert.equal(missingOriginRes.status, 403, `expected 403 for missing Origin on ${badPath}`);
    assert.equal(missingOriginRes.acao, undefined);
  }

  const evilWithToken = await rawRequest(port, `${tokenPrefix}/world.world.json`, {
    origin: 'https://evil.example',
  });
  assert.equal(evilWithToken.status, 403);
  assert.equal(evilWithToken.acao, undefined);
};

const assertCapabilityReads = async (port: number, tokenPrefix: string): Promise<void> => {
  const viewerManifest = await rawRequest(port, `${tokenPrefix}/world.world.json`, {
    origin: 'null',
  });
  assert.equal(viewerManifest.status, 200);
  assert.equal(viewerManifest.acao, 'null');
  assert.equal(viewerManifest.vary, 'Origin');
  assert.equal(viewerManifest.body, '{"id":"demo"}');

  const viewerChunk = await rawRequest(port, `${tokenPrefix}/chunks/c_0_0.glb`, {
    origin: 'null',
  });
  assert.equal(viewerChunk.status, 200);
  assert.equal(viewerChunk.acao, 'null');
  assert.equal(viewerChunk.body, 'glTF-chunk');

  const viewerPreflight = await rawRequest(
    port,
    `${tokenPrefix}/world.world.json`,
    { origin: 'null' },
    'OPTIONS',
  );
  assert.equal(viewerPreflight.status, 204);
  assert.equal(viewerPreflight.acao, 'null');
  assert.equal(viewerPreflight.vary, 'Origin');

  const directRead = await rawRequest(port, `${tokenPrefix}/structures/kiln_hall.glb`);
  assert.equal(directRead.status, 200);
  assert.equal(directRead.acao, undefined);
  assert.equal(directRead.body, 'glTF-structure');
};

const testCapabilityLoopbackGuard = async (): Promise<void> => {
  const files = new Map<string, string>([
    ['world.world.json', '{"id":"demo"}'],
    ['chunks/c_0_0.glb', 'glTF-chunk'],
    ['structures/kiln_hall.glb', 'glTF-structure'],
  ]);
  const handle = await startLoopbackServer({
    requireCapability: true,
    onRequest: (_req, res, url, cors) => {
      const key = url.pathname.replace(/^\/+/, '');
      const payload = files.get(key);
      if (!payload) {
        res.writeHead(404, { ...cors, 'content-type': 'text/plain; charset=utf-8' });
        res.end('Not found');
        return;
      }
      res.writeHead(200, { ...cors, 'content-type': 'application/octet-stream' });
      res.end(payload);
    },
  });
  try {
    const base = new URL(handle.baseUrl);
    assert.match(base.pathname, /^\/[0-9a-f]{48}$/);
    await assertCapabilityDenials(handle.port, base.pathname);
    await assertCapabilityReads(handle.port, base.pathname);
  } finally {
    await handle.close();
  }
};

const runTests = async (): Promise<void> => {
  await testDefaultLoopbackGuard();
  await testCapabilityLoopbackGuard();
};

runTests()
  .then(() => {
    console.log('loopback guard tests ok');
  })
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
