import assert from 'node:assert/strict';
import childProcess, { type SpawnOptions } from 'node:child_process';
import fs from 'node:fs';
import http, { Server } from 'node:http';
import path from 'node:path';
import { mock } from 'node:test';
import * as THREE from 'three';
import { runDevCommand } from '../../src/dev/cli';
import { startLoopbackServer } from '../../src/shared/loopback';
import { readSseUntil, withDevCli } from './support/dev';
import {
  CLI_BIN,
  commandOutput,
  exportSpec,
  pkgSpec,
  showcaseSource,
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
      {
        host: parsed.hostname,
        port: parsed.port,
        path: parsed.pathname,
        method,
        headers,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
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
      },
    );
    req.on('error', reject);
    req.end();
  });

const testCapabilityLoopbackGuard = async (): Promise<void> => {
  const files = new Map<string, string>([
    ['world.world.json', '{"id":"demo"}'],
    ['chunks/c_0_0.glb', 'glTF-chunk'],
  ]);
  const handle = await startLoopbackServer({
    requireCapability: true,
    onRequest: (_req, res, url, cors) => {
      const payload = files.get(url.pathname.replace(/^\/+/, ''));
      res.writeHead(payload ? 200 : 404, {
        ...cors,
        'content-type': 'application/octet-stream',
      });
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
      (
        await rawRequest(`${handle.baseUrl}/world.world.json`, {
          origin: 'https://evil.example',
        })
      ).status,
      403,
    );
    const ok = await rawRequest(`${handle.baseUrl}/world.world.json`, {
      origin: 'null',
    });
    assert.deepEqual(ok, {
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
    const direct = await rawRequest(`${handle.baseUrl}/chunks/c_0_0.glb`);
    assert.deepEqual(direct, {
      status: 200,
      acao: undefined,
      vary: undefined,
      body: 'glTF-chunk',
    });
  } finally {
    await handle.close();
  }
};

const testOverhangDiagnostic = async (temp: string): Promise<void> => {
  const badExprPath = path.join(temp, 'overhang_expr.ashfox');
  fs.writeFileSync(
    badExprPath,
    `ashfox 1
model overhang_demo {
  resource R : rig_contract { joint root { parent = none; role = root; channels = rotation; } joint head { parent = root; role = head; channels = rotation; } }
  skeleton S : R { bind root { parent_origin = (0u, 0u, 0u); } bind head { parent_origin = (0u, 8u, -5u); } }
  resource Skin : surface_contract { chart body { layout = box; coverage = opaque; } chart eye { layout = flat; coverage = opaque; } material = cutout; }
  surface s: Skin { material = cutout; texture t { background = bg; background_alpha = 0; palette { bg = #000000; dark = (#202020, #383838, #505050); light = (#a0a0a0, #d0d0d0, #f0f0f0); iris = (#1d6c78, #30a0b0, #6bd2e0); } chart body { layout = box; fill = dark; grain = none; pattern border { paint = light; width = 1px; edges = all; } } chart eye { layout = flat; fill = light; grain = none; pattern border { paint = iris; width = 1px; edges = all; } } } }
  component Body { requires rig skeleton: R; requires surface skin: Skin; bind bone root to skeleton.root; bind bone head to skeleton.head; geometry { bone root { cube base { at = (-4u, 0u, -4u); size = (8u, 8u, 8u); surface = skin.body; } bone head { cube skull { at = (-4u, 8u, -5u); size = (8u, 8u, 8u); surface = skin.body; } expression_slot face { at = (3u, 10u, -7.5u); size = (6u, 4u); u_axis = (-1u,0u,0u); v_axis = (0u,1u,0u); neutral = skin.eye; } } } } }
  settings { density = 16; forward = north; profile = prop; }
  skeleton = S; use b : Body { skeleton = R; skin = s; }
}`,
  );
  const res = await commandOutput(['check', badExprPath, '--json']);
  assert.equal(res.status, 0);
  const parsed = JSON.parse(res.stdout);
  assert.equal(parsed.result.audit.passed, false);
  assert.equal(
    parsed.result.audit.hardGates.find(
      (g: { id: string }) => g.id === 'no_overhanging_expression_slots',
    )?.passed,
    false,
  );
  const buildRes = await commandOutput(['build', badExprPath, '--json']);
  assert.notEqual(buildRes.status, 0);
  assert.match(buildRes.stdout + buildRes.stderr, /no_overhanging_expression_slots/);
};

const testDevHotReloadAndInspect = async (temp: string): Promise<void> => {
  const wsDir = path.join(temp, 'hotreload-ws');
  const configPath = writeWorkspace(wsDir, {
    name: 'hotreload-ws',
    packages: [
      pkgSpec({
        name: 'models',
        root: 'assets/models',
        entries: ['tideline_heron'],
      }),
    ],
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
    assert.match(await (await fetch(baseUrl)).text(), /Ashfox Dev/);
    const state = (await (await fetch(`${baseUrl}/api/state`)).json()) as {
      ok: boolean;
      revision: number;
      kind: string;
      auditScore: number;
      inspectRefs: unknown[];
    };
    assert.ok(
      state.ok &&
        state.kind === 'model' &&
        typeof state.auditScore === 'number' &&
        state.inspectRefs.length > 0,
    );
    const inspect = (await (await fetch(`${baseUrl}/api/inspect`)).json()) as {
      refs: { sourceRef: string; position?: number[]; dims?: number[] }[];
    };
    assert.ok(
      inspect.refs.some(
        (r) => r.sourceRef.includes('tideline_heron.ashfox:') && r.position && r.dims,
      ),
    );

    // Loopback CORS / Origin / Host security guard + /dist/ traversal rejection.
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

    type AssetEvent = {
      type?: string;
      kind?: string;
      assetId: string;
      url: string;
      hash: string;
      timestamp: number;
    };
    const latestBefore = (await (await fetch(latestUrl)).json()) as AssetEvent;
    assert.equal(latestBefore.url, '/dist/props/lantern.glb');
    const glbRes = await fetch(`${baseUrl}${latestBefore.url}`);
    assert.equal(glbRes.headers.get('content-type'), 'model/gltf-binary');
    assert.equal(
      Buffer.from(new Uint8Array(await glbRes.arrayBuffer()).subarray(0, 4)).toString('ascii'),
      'glTF',
    );
    const preflight = await fetch(`${baseUrl}/dist/game/manifest.json`, {
      method: 'OPTIONS',
      headers: { origin: 'http://127.0.0.1:5173' },
    });
    assert.equal(preflight.status, 204);
    assert.equal(preflight.headers.get('access-control-allow-origin'), 'http://127.0.0.1:5173');

    // Live SSE asset_updated + SDK enableHotReload + failed edit preserves last good artifact.
    const original = fs.readFileSync(modelPath, 'utf8');
    const events = await readSseUntil<AssetEvent>(
      baseUrl,
      () => fs.writeFileSync(modelPath, `${original}\n// hotreload edit\n`),
      (p) => p.type === 'asset_updated',
    );
    const sse = events.find((e) => e.type === 'asset_updated')!;
    assert.ok(sse && sse.assetId === 'tideline_heron' && sse.hash !== latestBefore.hash);
    const latestAfter = (await (await fetch(latestUrl)).json()) as AssetEvent;
    assert.equal(latestAfter.hash, sse.hash);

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
    assert.equal((await hr.refresh())?.hash, latestAfter.hash);
    assert.equal(sdkEvents.length, 1);
    runtime.dispose();
    assert.equal(await hr.refresh(), null);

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
    assert.equal(((await (await fetch(latestUrl)).json()) as AssetEvent).hash, latestAfter.hash);
    assert.equal((await fetch(`${baseUrl}/dist/game/manifest.json`)).status, 200);

    const exitCode = await new Promise<number | null>((resolve) => {
      child.once('exit', resolve);
      child.kill('SIGTERM');
    });
    assert.ok(exitCode === 0 || exitCode === 130 || exitCode === null);
  });
};

const testDevBrowserFailure = async (
  modelPath: string,
  executable: string,
  openerArgs: string[],
  reason: RegExp,
): Promise<void> => {
  const controller = new AbortController();
  const stdout = mock.method(process.stdout, 'write');
  const stderr = mock.method(process.stderr, 'write');
  const close = mock.method(Server.prototype, 'close');
  const spawnProcess = childProcess.spawn;
  let reportOpenerClosed!: (url: string) => void;
  const openerClosed = new Promise<string>((resolve) => {
    reportOpenerClosed = resolve;
  });
  const launch = mock.method(
    childProcess,
    'spawn',
    (command: string, args: string[], options: SpawnOptions = {}) => {
      if (!options.detached) return spawnProcess(command, args, options);
      const child = spawnProcess(executable, openerArgs, options);
      child.once('close', () => reportOpenerClosed(args.at(-1)!));
      return child;
    },
  );
  const done = runDevCommand(['dev', modelPath, '--port', '0'], CLI_BIN, controller.signal);
  try {
    const url = await Promise.race([
      openerClosed,
      done.then(() => assert.fail('dev exited early')),
    ]);
    assert.ok(
      stdout.mock.calls.some(({ arguments: [l] }) => l === `Ashfox Dev listening at ${url}\n`),
    );
    const warnings = stderr.mock.calls
      .map(({ arguments: [l] }) => String(l))
      .filter((l) => l.includes('Warning: Could not open the browser'));
    assert.equal(warnings.length, 1);
    assert.match(warnings[0]!, reason);
    assert.equal(
      (await fetch(`${url}/api/state`, { signal: AbortSignal.timeout(5000) })).status,
      200,
    );
    assert.equal(close.mock.callCount(), 0);
  } finally {
    controller.abort();
    await done.finally(() => [launch, close, stderr, stdout].forEach((s) => s.mock.restore()));
  }
  assert.equal(close.mock.callCount(), 1);
};

const testDevSelectedAuditScore = async (temp: string): Promise<void> => {
  const devDir = path.join(temp, 'dev-select');
  const wsPath = writeWorkspace(devDir, {
    name: 'dev_select',
    packages: [
      pkgSpec({
        name: 'models',
        root: 'assets/models',
        entries: ['tideline_heron'],
      }),
      pkgSpec({
        name: 'builds',
        root: 'assets/structures',
        entries: ['stone_pad'],
      }),
    ],
    showcaseCopies: ['models/tideline_heron.ashfox'],
    files: {
      'assets/structures/stone_pad.ashfox':
        'ashfox 1\nstructure stone_pad { size = (5b, 3b, 5b); palette { stone = stone_bricks; } box { from = (0b, 0b, 0b); to = (4b, 0b, 4b); block = stone; } }\n',
    },
  });
  const checked = JSON.parse((await commandOutput(['check', wsPath, '--json'])).stdout);
  const first = checked.result.products[0];
  assert.equal(first.entry.entryName, 'stone_pad');
  const standalone = path.join(temp, 'dev-standalone/tideline_heron.ashfox');
  fs.mkdirSync(path.dirname(standalone), { recursive: true });
  fs.writeFileSync(standalone, showcaseSource('models/tideline_heron.ashfox'));
  const readScore = (entry: string) =>
    withDevCli(
      entry,
      async (url) =>
        (
          (await (await fetch(`${url}/api/state`)).json()) as {
            auditScore: number;
          }
        ).auditScore,
    );
  const expected = await readScore(standalone);
  const selected = await readScore(path.join(devDir, 'assets/models/tideline_heron.ashfox'));
  assert.equal(selected, expected);
  assert.notEqual(selected, Number(first.audit.score.toFixed(2)));
};

void withTempDir('ashfox-hotreload-', async (temp) => {
  await testCapabilityLoopbackGuard();
  await testOverhangDiagnostic(temp);
  await testDevHotReloadAndInspect(temp);
  Object.assign(globalThis, { ASHFOX_DEV_VIEWER_BUNDLE: '' });
  const modelPath = path.join(temp, 'tideline_heron.ashfox');
  fs.writeFileSync(modelPath, showcaseSource('models/tideline_heron.ashfox'));
  await testDevBrowserFailure(modelPath, path.join(temp, 'missing-browser'), [], /ENOENT/);
  await testDevBrowserFailure(
    modelPath,
    process.execPath,
    ['-e', 'process.exit(1)'],
    /exit code 1/,
  );
  await testDevSelectedAuditScore(temp);
  process.stdout.write(
    'hotreload: loopback, overhang, SSE, latest.json, /dist/ CORS, browser fallback & audit passed\n',
  );
}).catch((error: unknown) => {
  process.stderr.write(`${error instanceof Error ? error.stack : String(error)}\n`);
  process.exit(1);
});
