import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import ts from 'typescript';
import * as THREE from 'three';
import type { CompiledBundle } from '@ashfox/asset-build';
import { collectDistFiles, resolveHotReloadUrl } from '../../src/dev/dist';

const root = path.resolve(__dirname, '../../../..');
const cli = path.join(root, 'apps/cli/dist/ashfox.cjs');

const runCli = (args: string[]) =>
  spawnSync(process.execPath, [cli, ...args], {
    encoding: 'utf8',
    timeout: 120000,
  });

const rawGet = (
  url: string,
  headers: Readonly<Record<string, string>>,
): Promise<{ readonly status: number; readonly acao: string | undefined }> =>
  new Promise((resolve, reject) => {
    const req = http.get(url, { headers }, (res) => {
      res.resume();
      const acao = res.headers['access-control-allow-origin'];
      resolve({ status: res.statusCode ?? 0, acao: Array.isArray(acao) ? acao[0] : acao });
    });
    req.on('error', reject);
  });

const waitForUrl = (child: ReturnType<typeof spawn>): Promise<string> =>
  new Promise((resolve, reject) => {
    let buffer = '';
    const timer = setTimeout(
      () => reject(new Error(`Timed out waiting for dev server: ${buffer}`)),
      30000,
    );
    child.stdout?.setEncoding('utf8');
    child.stdout?.on('data', (chunk: string) => {
      buffer += chunk;
      const match = /http:\/\/127\.0\.0\.1:\d+/.exec(buffer);
      if (match) {
        clearTimeout(timer);
        resolve(match[0]);
      }
    });
    child.once('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(`ashfox dev exited early (${code}): ${buffer}`));
    });
  });

const testCheckJsonSuggestedFix = (temp: string): void => {
  const badExprPath = path.join(temp, 'overhang_expr.ashfox');
  fs.writeFileSync(
    badExprPath,
    `ashfox 1
model overhang_demo {
  rig contract R {
    joint root { parent = none; role = root; channels = rotation; }
    joint head { parent = root; role = head; channels = rotation; }
  }
  skeleton S implements R {
    bind root { parent_origin = (0u, 0u, 0u); }
    bind head { parent_origin = (0u, 8u, -5u); }
  }
  surface contract Skin {
    chart body box { coverage = opaque; }
    chart eye flat { coverage = opaque; }
    material = cutout;
  }
  surface s: Skin {
    material = cutout;
    texture t {
      background = bg; background_alpha = 0;
      palette { bg = #000000; dark = (#202020, #383838, #505050); light = (#a0a0a0, #d0d0d0, #f0f0f0); iris = (#1d6c78, #30a0b0, #6bd2e0); }
      chart body box { fill = dark; grain = none; pattern border { paint = light; width = 1px; edges = all; } }
      chart eye flat { fill = light; grain = none; pattern border { paint = iris; width = 1px; edges = all; } }
    }
  }
  component Body {
    requires rig skeleton: R;
    requires surface skin: Skin;
    bind bone root to skeleton.root;
    bind bone head to skeleton.head;
    geometry {
      bone root {
        cube base { origin = (-4u, 0u, -4u); size = (8u, 8u, 8u); surface = skin.body; }
        bone head {
          cube skull { origin = (-4u, 8u, -5u); size = (8u, 8u, 8u); surface = skin.body; }
          expression_slot face { origin = (3u, 10u, -7.5u); size = (6u, 4u); u_axis = (-1u,0u,0u); v_axis = (0u,1u,0u); neutral = skin.eye; }
        }
      }
    }
  }
  settings { density = 16; forward = north; profile = prop; }
  skeleton = S;
  use Body as b { skeleton = R; skin = s; }
}`,
  );
  const res = runCli(['check', badExprPath, '--json']);
  assert.equal(res.status, 0, res.stdout + res.stderr);
  const parsed = JSON.parse(res.stdout) as {
    ok: boolean;
    result: {
      audit: {
        hardGates: readonly {
          id: string;
          passed: boolean;
          suggestedFix?: {
            target: string;
            field: string;
            delta?: readonly [number, number, number];
            hint: string;
          };
        }[];
        topDeductions: readonly {
          metricId: string;
          suggestedFix?: {
            target: string;
            field: string;
            delta?: readonly [number, number, number];
            hint: string;
          };
        }[];
      };
    };
  };
  assert.equal(parsed.ok, true);
  const gate = parsed.result.audit.hardGates.find(
    (g) => g.id === 'no_overhanging_expression_slots',
  );
  assert.equal(gate?.passed, false);
  assert.equal(gate?.suggestedFix?.target, 'b/root/head/face/neutral');
  assert.equal(gate?.suggestedFix?.field, 'origin');
  assert.deepEqual(gate?.suggestedFix?.delta, [0, 0, 2.52]);
  const ded = parsed.result.audit.topDeductions.find(
    (d) => d.metricId === 'gate.no_overhanging_expression_slots',
  );
  assert.deepEqual(ded?.suggestedFix, gate?.suggestedFix);
};

const testDevHotReloadDistAndLatest = async (temp: string): Promise<void> => {
  const wsDir = path.join(temp, 'hotreload-ws');
  const modelDir = path.join(wsDir, 'assets/models');
  fs.mkdirSync(modelDir, { recursive: true });
  const modelPath = path.join(modelDir, 'tideline_heron.ashfox');
  fs.copyFileSync(path.join(root, 'docs/showcase/assets/models/tideline_heron.ashfox'), modelPath);
  const configPath = path.join(wsDir, '.ashfoxworkspace');
  fs.writeFileSync(
    configPath,
    JSON.stringify({
      format: 'ashfox-workspace',
      version: 2,
      name: 'hotreload-ws',
      packages: [
        {
          name: 'models',
          root: 'assets/models',
          manifest: {
            format: 'ashfox-package',
            version: 1,
            dependencies: [],
            entries: [{ name: 'tideline_heron', path: 'tideline_heron.ashfox' }],
            modules: [],
          },
        },
      ],
      include: ['assets/**/*.ashfox'],
      ignore: [],
      build: { directory: 'dist/build' },
      exports: [
        {
          name: 'lantern',
          entry: { packageName: 'models', entryName: 'tideline_heron' },
          format: 'glb',
          directory: 'dist/props',
        },
      ],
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
    }),
  );

  const child = spawn(process.execPath, [cli, 'dev', configPath, '--port', '0', '--no-open'], {
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let aborted = false;
  try {
    const baseUrl = await waitForUrl(child);

    const latestBeforeRes = await fetch(`${baseUrl}/events/latest.json`);
    assert.equal(latestBeforeRes.status, 200);
    assert.equal(latestBeforeRes.headers.get('access-control-allow-origin'), null);
    // Security: only the server's own loopback authority, and CORS only for loopback pages.
    const port = new URL(baseUrl).port;
    const latestUrl = `${baseUrl}/events/latest.json`;
    const gamePage = 'http://localhost:5173';
    assert.deepEqual(await rawGet(latestUrl, { origin: gamePage }), {
      status: 200,
      acao: gamePage,
    });
    assert.equal((await rawGet(latestUrl, { origin: 'https://evil.example' })).status, 403);
    assert.equal((await rawGet(latestUrl, { host: `evil.example:${port}` })).status, 403);
    assert.equal((await rawGet(latestUrl, { host: `localhost:${port}` })).status, 200);
    assert.equal((await rawGet(latestUrl, { host: 'localhost:1' })).status, 403);
    const latestBefore = (await latestBeforeRes.json()) as {
      type: string;
      assetId: string;
      kind: string;
      url: string;
      hash: string;
      timestamp: number;
    };
    assert.equal(latestBefore.type, 'asset_updated');
    assert.equal(latestBefore.assetId, 'tideline_heron');
    assert.equal(latestBefore.kind, 'model');
    assert.equal(latestBefore.url, '/dist/props/lantern.glb');
    const primaryRes = await fetch(`${baseUrl}${latestBefore.url}`);
    assert.equal(primaryRes.status, 200);
    assert.equal(primaryRes.headers.get('content-type'), 'model/gltf-binary');
    const primaryBytes = new Uint8Array(await primaryRes.arrayBuffer());
    assert.equal(Buffer.from(primaryBytes.subarray(0, 4)).toString('ascii'), 'glTF');
    assert.ok(latestBefore.hash.length > 0);
    assert.equal(typeof latestBefore.timestamp, 'number');

    const manifestRes = await fetch(`${baseUrl}/dist/game/assets.json`);
    assert.equal(manifestRes.status, 200);
    assert.match(manifestRes.headers.get('content-type') ?? '', /application\/json/);
    const manifestJson = (await manifestRes.json()) as {
      assets: readonly { id: string; model?: string }[];
    };
    const glbRel = manifestJson.assets[0]?.model;
    assert.ok(glbRel);

    const glbRes = await fetch(`${baseUrl}/dist/game/${glbRel}`);
    assert.equal(glbRes.status, 200);
    assert.equal(glbRes.headers.get('content-type'), 'model/gltf-binary');
    assert.ok((await glbRes.arrayBuffer()).byteLength > 0);

    const preflight = await fetch(`${baseUrl}/dist/game/assets.json`, {
      method: 'OPTIONS',
      headers: { origin: 'http://127.0.0.1:5173' },
    });
    assert.equal(preflight.status, 204);
    assert.equal(preflight.headers.get('access-control-allow-origin'), 'http://127.0.0.1:5173');

    const traversal = await fetch(`${baseUrl}/dist/../.ashfoxworkspace`);
    assert.equal(traversal.status, 404);

    const sseAbort = new AbortController();
    const sseRes = await fetch(`${baseUrl}/events`, { signal: sseAbort.signal });
    assert.equal(sseRes.status, 200);
    const reader = sseRes.body!.getReader();
    const decoder = new TextDecoder();
    const first = await reader.read();
    assert.match(decoder.decode(first.value), /ready/);

    const original = fs.readFileSync(modelPath, 'utf8');
    fs.writeFileSync(modelPath, `${original}\n// hotreload edit\n`);

    let sseEvent: typeof latestBefore | null = null;
    for (let i = 0; i < 8; i += 1) {
      const next = await reader.read();
      const text = decoder.decode(next.value ?? new Uint8Array());
      for (const line of text.split('\n')) {
        if (!line.startsWith('data: ')) continue;
        const payload = JSON.parse(line.slice(6)) as { type?: string };
        if (payload.type === 'asset_updated') {
          sseEvent = payload as typeof latestBefore;
        }
      }
      if (sseEvent) break;
    }
    sseAbort.abort();
    assert.ok(sseEvent, 'Expected SSE asset_updated event after edit');
    assert.equal(sseEvent.assetId, 'tideline_heron');
    assert.equal(sseEvent.kind, 'model');
    assert.notEqual(sseEvent.hash, latestBefore.hash);

    const latestAfterRes = await fetch(`${baseUrl}/events/latest.json`);
    assert.equal(latestAfterRes.status, 200);
    const latestAfter = (await latestAfterRes.json()) as typeof latestBefore;
    assert.equal(latestAfter.hash, sseEvent.hash);
    assert.equal(latestAfter.timestamp, sseEvent.timestamp);

    // Verify generated Three.js SDK enableHotReload() connects to live /events/latest.json and cleans up on dispose().
    const sdkBuild = runCli(['build', configPath, '--sdk', 'three', '--json']);
    assert.equal(sdkBuild.status, 0, sdkBuild.stdout + sdkBuild.stderr);
    const sdkPath = path.join(wsDir, 'dist/build/sdk/ashfox-three.ts');
    const sdkJs = ts.transpileModule(fs.readFileSync(sdkPath, 'utf8'), {
      compilerOptions: {
        target: ts.ScriptTarget.ES2022,
        module: ts.ModuleKind.CommonJS,
        esModuleInterop: true,
      },
    }).outputText;
    const sdkMod = { exports: {} as Record<string, unknown> };
    new Function('exports', 'require', 'module', sdkJs)(
      sdkMod.exports,
      createRequire(path.join(root, 'package.json')),
      sdkMod,
    );
    const { createAshfoxRuntime } = sdkMod.exports as {
      createAshfoxRuntime: (opts: Record<string, unknown>) => {
        enableHotReload: (o?: Record<string, unknown>) => {
          refresh: () => Promise<typeof latestBefore | null>;
          close: () => void;
        };
        dispose: () => void;
      };
    };
    const sdkEvents: Array<typeof latestBefore> = [];
    const runtime = createAshfoxRuntime({
      scene: new THREE.Scene(),
      manifestUrl: `${baseUrl}/dist/game/assets.json`,
      fetchFn: fetch,
    });
    const hrHandle = runtime.enableHotReload({
      devServerUrl: baseUrl,
      onAssetUpdated: (ev: typeof latestBefore) => sdkEvents.push(ev),
    });
    const pulled = await hrHandle.refresh();
    assert.equal(pulled?.hash, latestAfter.hash);
    assert.equal(sdkEvents.length, 1);
    runtime.dispose();
    assert.equal(await hrHandle.refresh(), null);

    // Failed bundle delivery (e.g. model compiles for check/viewer, but fails delivery gate)
    // must surface diagnostics, emit no asset_updated, and preserve /events/latest.json + /dist/.
    const failAbort = new AbortController();
    const failSse = await fetch(`${baseUrl}/events`, { signal: failAbort.signal });
    assert.equal(failSse.status, 200);
    const failReader = failSse.body!.getReader();
    const failDecoder = new TextDecoder();
    await failReader.read(); // ready

    fs.writeFileSync(
      modelPath,
      `ashfox 1
model tideline_heron {
  surface contract Skin { chart body box { coverage = opaque; } material = opaque; }
  surface s: Skin {
    material = opaque;
    texture t {
      background = bg; background_alpha = 255;
      palette { bg = #101014; tone = (#404048, #686874, #90909e); trim = (#24242a, #484854, #707080); }
      chart body box { fill = tone; pattern border { paint = trim; width = 1px; edges = all; } }
    }
  }
  component Box {
    requires surface skin: Skin;
    geometry { cube body { origin = (-2u, 12u, -2u); size = (4u, 4u, 4u); surface = skin.body; } }
  }
  settings { density = 16; forward = north; profile = prop; }
  use Box as b { skin = s; }
}`,
    );

    let sawUpdate = false;
    let sawAssetUpdated = false;
    for (let i = 0; i < 6; i += 1) {
      const next = await failReader.read();
      const chunk = failDecoder.decode(next.value ?? new Uint8Array());
      for (const line of chunk.split('\n')) {
        if (!line.startsWith('data: ')) continue;
        const payload = JSON.parse(line.slice(6)) as { kind?: string; type?: string };
        if (payload.kind === 'update') sawUpdate = true;
        if (payload.type === 'asset_updated') sawAssetUpdated = true;
      }
      if (sawUpdate) break;
    }
    failAbort.abort();
    assert.equal(sawUpdate, true);
    assert.equal(sawAssetUpdated, false);

    const errStateRes = await fetch(`${baseUrl}/api/state`);
    const errState = (await errStateRes.json()) as {
      ok: boolean;
      diagnostics: readonly { message: string }[];
    };
    assert.equal(errState.ok, false);
    assert.ok(errState.diagnostics.length > 0);

    const preservedLatestRes = await fetch(`${baseUrl}/events/latest.json`);
    const preservedLatest = (await preservedLatestRes.json()) as typeof latestBefore;
    assert.equal(preservedLatest.hash, latestAfter.hash);
    assert.equal((await fetch(`${baseUrl}/dist/game/assets.json`)).status, 200);

    aborted = true;
    const exitCode = await new Promise<number | null>((resolve) => {
      child.once('exit', resolve);
      child.kill('SIGTERM');
    });
    assert.ok(exitCode === 0 || exitCode === 130 || exitCode === null);
  } finally {
    if (!aborted && !child.killed) child.kill('SIGKILL');
  }
};

type AssetKind = CompiledBundle['catalog']['assets'][number]['kind'];
type DistFixture = readonly [string, AssetKind, readonly string[], string | null];

const makeDistBundle = (fixtures: readonly DistFixture[]): CompiledBundle => {
  const artifacts: { readonly path: string; readonly bytes: Uint8Array }[] = [];
  const assets = fixtures.map(([id, kind, rels]) => ({
    id,
    kind,
    directory: `dist/${id}`,
    metadata: {} as CompiledBundle['catalog']['assets'][number]['metadata'],
    files: [...rels].sort().map((rel) => {
      const fullPath = `assets/${id}/${rel}`;
      const bytes = Buffer.from(rel, 'utf8');
      artifacts.push({ path: fullPath, bytes });
      return { path: fullPath, sha256: '0', byteLength: bytes.byteLength };
    }),
  }));
  return { catalog: { assets }, artifacts } as unknown as CompiledBundle;
};

const testPrimaryArtifactUrls = (): void => {
  const fixtures: readonly DistFixture[] = [
    ['lantern', 'model', ['ashfox-lineage.json', 'lantern.bat.bin', 'lantern.glb'], 'lantern.glb'],
    [
      'java-lantern',
      'model',
      [
        'assets/ashfox/blockstates/nested/models/block/lantern.json',
        'assets/ashfox/models/block/nested/models/block/lantern.json',
      ],
      'assets/ashfox/models/block/nested/models/block/lantern.json',
    ],
    ['world', 'world', ['chunks/0_0.glb', 'world.world.json', 'horizon.glb'], 'world.world.json'],
    [
      'house',
      'structure',
      ['ashfox-lineage.json', 'house.glb', 'house.structure.json'],
      'house.glb',
    ],
    ['hero', 'sprite', ['hero.hooks.json', 'hero.png', 'hero.sprite.json'], 'hero.png'],
    ['spark', 'vfx', ['spark.bedrock/p.json', 'spark.flipbook.json', 'spark.glb'], 'spark.glb'],
    ['click', 'sound', ['click.hooks.json', 'click/default.wav'], 'click/default.wav'],
    ['game', 'pack', ['game-assets/assets.json'], 'assets.json'],
    ['broken', 'model', ['ashfox-lineage.json'], null],
  ];
  const dist = collectDistFiles(makeDistBundle(fixtures));
  for (const [id, kind, , primary] of fixtures) {
    const expectedUrl = primary ? `/dist/${id}/${primary}` : '/api/state';
    assert.equal(resolveHotReloadUrl(dist.urls, [id]), expectedUrl);
    if (!primary) continue;
    const expectedPayload = kind === 'pack' ? `game-assets/${primary}` : primary;
    assert.equal(
      Buffer.from(dist.files.get(`${id}/${primary}`)!).toString('utf8'),
      expectedPayload,
    );
  }
  assert.equal(resolveHotReloadUrl(dist.urls, []), '/api/state');
  assert.equal(resolveHotReloadUrl(dist.urls, ['unexported']), '/api/state');
};

const main = async (): Promise<void> => {
  const temp = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'ashfox-hotreload-'));
  try {
    testPrimaryArtifactUrls();
    testCheckJsonSuggestedFix(temp);
    await testDevHotReloadDistAndLatest(temp);
    process.stdout.write(
      'hotreload: check --json suggestedFix, SSE asset_updated, latest.json, and /dist/ CORS passed\n',
    );
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
};

void main();
