import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import * as THREE from 'three';
import { startLoopbackServer } from '../../src/shared/loopback';
import { readSseUntil, withDevCli } from './support/dev';
import {
  commandOutput,
  exportSpec,
  pkgSpec,
  withTempDir,
  writeWorkspace,
} from './support/observecheck';
import { loadThreeSdk } from './support/sdkreal';

const rawRequest = (
  url: string,
  headers: Readonly<Record<string, string>> = {},
  method = 'GET',
): Promise<{ status: number; acao?: string; vary?: string; body: string }> =>
  new Promise((resolve, reject) => {
    const parsed = new URL(url);
    const req = http.request(
      { host: parsed.hostname, port: parsed.port, path: parsed.pathname, method, headers },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () =>
          resolve({
            status: res.statusCode ?? 0,
            acao:
              typeof res.headers['access-control-allow-origin'] === 'string'
                ? res.headers['access-control-allow-origin']
                : undefined,
            vary: typeof res.headers.vary === 'string' ? res.headers.vary : undefined,
            body: Buffer.concat(chunks).toString('utf8'),
          }),
        );
      },
    );
    req.on('error', reject);
    req.end();
  });

// 1. Fail-closed loopback capability token, path traversal, and Origin guard.
const testCapabilityLoopbackGuard = async (): Promise<void> => {
  const files = new Map<string, string>([
    ['world.world.json', '{"id":"demo"}'],
    ['chunks/c_0_0.glb', 'glTF-chunk'],
  ]);
  const handle = await startLoopbackServer({
    requireCapability: true,
    onRequest: (_req, res, url, cors) => {
      const payload = files.get(url.pathname.replace(/^\/+/, ''));
      res.writeHead(payload ? 200 : 404, { ...cors, 'content-type': 'application/octet-stream' });
      res.end(payload ?? 'Not found');
    },
  });
  try {
    const base = new URL(handle.baseUrl);
    assert.match(base.pathname, /^\/[0-9a-f]{48}$/);
    const origin = `http://127.0.0.1:${handle.port}`;
    for (const badPath of ['/world.world.json', `${base.pathname}/../world.world.json`]) {
      assert.equal((await rawRequest(origin + badPath, { origin: 'null' })).status, 403);
      assert.equal((await rawRequest(origin + badPath)).status, 403);
    }
    assert.equal(
      (await rawRequest(`${handle.baseUrl}/world.world.json`, { origin: 'https://evil.example' }))
        .status,
      403,
    );
    assert.deepEqual(await rawRequest(`${handle.baseUrl}/world.world.json`, { origin: 'null' }), {
      status: 200,
      acao: 'null',
      vary: 'Origin',
      body: '{"id":"demo"}',
    });
    const pre = await rawRequest(
      `${handle.baseUrl}/world.world.json`,
      { origin: 'null' },
      'OPTIONS',
    );
    assert.equal(pre.status, 204);
    assert.equal(pre.acao, 'null');
    assert.equal((await rawRequest(`${handle.baseUrl}/chunks/c_0_0.glb`)).status, 200);
  } finally {
    await handle.close();
  }
};

// 2. Live dev server CORS/Host/traversal security, SSE asset_updated, SDK hot-reload, and error resilience.
const testDevHotReload = async (temp: string): Promise<void> => {
  const wsDir = path.join(temp, 'ws');
  const configPath = writeWorkspace(wsDir, {
    name: 'hotreload_test',
    packages: [pkgSpec({ name: 'models', root: 'assets/models', entries: ['tideline_heron'] })],
    exports: [exportSpec('lantern', 'models', 'tideline_heron', 'glb', 'dist/props')],
    packs: [
      {
        name: 'game',
        format: 'game_assets',
        directory: 'dist/game',
        archive: false,
        audio: 'wav',
        unitsPerMeter: 1,
        pixelsPerUnit: 16,
        spriteFilter: 'nearest',
        assets: [{ id: 'prop.lantern', source: 'lantern', path: 'models/lantern' }],
      },
    ],
    showcaseCopies: ['models/tideline_heron.ashfox'],
  });
  const modelPath = path.join(wsDir, 'assets/models/tideline_heron.ashfox');

  await withDevCli(configPath, async (baseUrl, child) => {
    const state = (await (await fetch(`${baseUrl}/api/state`)).json()) as {
      ok: boolean;
      kind: string;
      inspectRefs: unknown[];
    };
    assert.ok(state.ok && state.kind === 'model' && state.inspectRefs.length > 0);

    const latestUrl = `${baseUrl}/events/latest.json`;
    const port = new URL(baseUrl).port;
    assert.equal(
      (await rawRequest(latestUrl, { origin: 'http://localhost:5173' })).acao,
      'http://localhost:5173',
    );
    assert.equal((await rawRequest(latestUrl, { origin: 'null' })).status, 403);
    assert.equal((await rawRequest(latestUrl, { origin: 'https://evil.example' })).status, 403);
    assert.equal((await rawRequest(latestUrl, { host: `evil.example:${port}` })).status, 403);
    assert.equal((await rawRequest(latestUrl, { host: 'localhost:1' })).status, 403);
    assert.equal((await fetch(`${baseUrl}/dist/../.ashfoxworkspace`)).status, 404);

    type AssetEvent = { type?: string; kind?: string; assetId: string; url: string; hash: string };
    const latestBefore = (await (await fetch(latestUrl)).json()) as AssetEvent;
    assert.equal(latestBefore.url, '/dist/props/lantern.glb');
    const glbRes = await fetch(`${baseUrl}${latestBefore.url}`);
    assert.equal(
      Buffer.from(new Uint8Array(await glbRes.arrayBuffer()).subarray(0, 4)).toString('ascii'),
      'glTF',
    );

    const original = fs.readFileSync(modelPath, 'utf8');
    const events = await readSseUntil<AssetEvent>(
      baseUrl,
      () => fs.writeFileSync(modelPath, `${original}\n// edit\n`),
      (p) => p.type === 'asset_updated',
    );
    const sse = events.find((e) => e.type === 'asset_updated')!;
    assert.ok(sse && sse.assetId === 'tideline_heron' && sse.hash !== latestBefore.hash);

    assert.equal(
      (await commandOutput(['build', configPath, '--sdk', 'three', '--json'])).status,
      0,
    );
    const createAshfoxRuntime = loadThreeSdk(path.join(wsDir, 'dist/build/sdk'));
    const sdkEvents: AssetEvent[] = [];
    const runtime = createAshfoxRuntime({
      scene: new THREE.Scene(),
      manifestUrl: `${baseUrl}/dist/game/manifest.json`,
      fetchFn: fetch,
    });
    const hr = runtime.enableHotReload({
      devServerUrl: baseUrl,
      onAssetUpdated: (ev: AssetEvent) => sdkEvents.push(ev),
    });
    assert.equal((await hr.refresh())?.hash, sse.hash);
    assert.equal(sdkEvents.length, 1);
    runtime.dispose();

    const failEvents = await readSseUntil<{ kind?: string; type?: string }>(
      baseUrl,
      () => fs.writeFileSync(modelPath, 'ashfox 1\nmodel tideline_heron { broken }\n'),
      (p) => p.kind === 'update',
      6,
    );
    assert.ok(
      failEvents.some((e) => e.kind === 'update') &&
        !failEvents.some((e) => e.type === 'asset_updated'),
    );
    assert.equal(((await (await fetch(latestUrl)).json()) as AssetEvent).hash, sse.hash);

    const exitCode = await new Promise<number | null>((resolve) => {
      child.once('exit', resolve);
      child.kill('SIGTERM');
    });
    assert.ok(exitCode === 0 || exitCode === 130 || exitCode === null);
  });
};

void withTempDir('ashfox-hotreload-', async (temp) => {
  await testCapabilityLoopbackGuard();
  await testDevHotReload(temp);
  process.stdout.write(
    'hotreload: loopback security, SSE, latest.json, /dist/ CORS & SDK hot-reload passed\n',
  );
}).catch((error: unknown) => {
  process.stderr.write(`${error instanceof Error ? error.stack : String(error)}\n`);
  process.exit(1);
});
