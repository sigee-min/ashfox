import assert from 'node:assert/strict';
import childProcess, { type SpawnOptions } from 'node:child_process';
import fs from 'node:fs';
import http, { Server } from 'node:http';
import path from 'node:path';
import { mock } from 'node:test';
import * as THREE from 'three';
import { runDevCommand } from '../../src/dev/cli';
import { readSseUntil, withDevCli } from './support/dev';
import {
  CLI_BIN,
  commandOutput,
  pkgSpec,
  showcaseSource,
  withTempDir,
  writeWorkspace,
} from './support/observecheck';
import { loadThreeSdk } from './support/sdkreal';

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

const testOverhangDiagnostic = async (temp: string): Promise<void> => {
  const badExprPath = path.join(temp, 'overhang_expr.ashfox');
  fs.writeFileSync(
    badExprPath,
    `ashfox 1
model overhang_demo {
  resource R : rig_contract {
    joint root { parent = none; role = root; channels = rotation; }
    joint head { parent = root; role = head; channels = rotation; }
  }
  skeleton S : R {
    bind root { parent_origin = (0u, 0u, 0u); }
    bind head { parent_origin = (0u, 8u, -5u); }
  }
  resource Skin : surface_contract {
    chart body { layout = box; coverage = opaque; }
    chart eye { layout = flat; coverage = opaque; }
    material = cutout;
  }
  surface s: Skin {
    material = cutout;
    texture t {
      background = bg; background_alpha = 0;
      palette { bg = #000000; dark = (#202020, #383838, #505050); light = (#a0a0a0, #d0d0d0, #f0f0f0); iris = (#1d6c78, #30a0b0, #6bd2e0); }
      chart body { layout = box; fill = dark; grain = none; pattern border { paint = light; width = 1px; edges = all; } }
      chart eye { layout = flat; fill = light; grain = none; pattern border { paint = iris; width = 1px; edges = all; } }
    }
  }
  component Body {
    requires rig skeleton: R;
    requires surface skin: Skin;
    bind bone root to skeleton.root;
    bind bone head to skeleton.head;
    geometry {
      bone root {
        cube base { at = (-4u, 0u, -4u); size = (8u, 8u, 8u); surface = skin.body; }
        bone head {
          cube skull { at = (-4u, 8u, -5u); size = (8u, 8u, 8u); surface = skin.body; }
          expression_slot face { at = (3u, 10u, -7.5u); size = (6u, 4u); u_axis = (-1u,0u,0u); v_axis = (0u,1u,0u); neutral = skin.eye; }
        }
      }
    }
  }
  settings { density = 16; forward = north; profile = prop; }
  skeleton = S;
  use b : Body { skeleton = R; skin = s; }
}`,
  );
  const res = await commandOutput(['check', badExprPath, '--json']);
  assert.equal(res.status, 0, res.stdout + res.stderr);
  const parsed = JSON.parse(res.stdout);
  assert.equal(parsed.ok, true);
  assert.equal(parsed.result.audit.passed, false);
  const overhang = parsed.result.audit.hardGates.find(
    (g: { id: string; passed: boolean; message: string }) =>
      g.id === 'no_overhanging_expression_slots',
  );
  assert.equal(overhang?.passed, false);
  assert.match(overhang?.message ?? '', /expression_slot/);
  const buildRes = await commandOutput(['build', badExprPath, '--json']);
  assert.notEqual(buildRes.status, 0, buildRes.stdout + buildRes.stderr);
  assert.match(buildRes.stdout + buildRes.stderr, /no_overhanging_expression_slots/);
};

const testDevHotReloadAndInspect = async (temp: string): Promise<void> => {
  const wsDir = path.join(temp, 'hotreload-ws');
  const configPath = writeWorkspace(wsDir, {
    name: 'hotreload-ws',
    packages: [pkgSpec({ name: 'models', root: 'assets/models', entries: ['tideline_heron'] })],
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
    showcaseCopies: ['models/tideline_heron.ashfox'],
  });
  const modelPath = path.join(wsDir, 'assets/models/tideline_heron.ashfox');

  await withDevCli(configPath, async (baseUrl, child) => {
    const htmlRes = await fetch(baseUrl);
    assert.equal(htmlRes.status, 200);
    assert.match(await htmlRes.text(), /Ashfox Dev/);

    const state = (await (await fetch(`${baseUrl}/api/state`)).json()) as {
      ok: boolean;
      revision: number;
      kind: string;
      auditScore: number | null;
      inspectRefs: readonly { symbol: string; sourceRef: string }[];
    };
    assert.equal(state.ok, true);
    assert.equal(state.kind, 'model');
    assert.ok(typeof state.auditScore === 'number');
    assert.ok(state.inspectRefs.length > 0);

    const inspectJson = (await (await fetch(`${baseUrl}/api/inspect`)).json()) as {
      refs: readonly {
        symbol: string;
        sourceRef: string;
        position?: readonly number[];
        dims?: readonly number[];
      }[];
    };
    assert.ok(inspectJson.refs.some((r) => r.sourceRef.includes('tideline_heron.ashfox:')));
    assert.ok(inspectJson.refs.some((r) => Boolean(r.position && r.dims)));

    const latestUrl = `${baseUrl}/events/latest.json`;
    const latestBeforeRes = await fetch(latestUrl);
    assert.equal(latestBeforeRes.status, 200);
    assert.equal(latestBeforeRes.headers.get('access-control-allow-origin'), null);
    const port = new URL(baseUrl).port;
    const gamePage = 'http://localhost:5173';
    assert.deepEqual(await rawGet(latestUrl, { origin: gamePage }), {
      status: 200,
      acao: gamePage,
    });
    assert.equal((await rawGet(latestUrl, { origin: 'https://evil.example' })).status, 403);
    assert.equal((await rawGet(latestUrl, { host: `evil.example:${port}` })).status, 403);
    assert.equal((await rawGet(latestUrl, { host: `localhost:${port}` })).status, 200);
    assert.equal((await rawGet(latestUrl, { host: 'localhost:1' })).status, 403);

    type AssetEvent = {
      type?: string;
      kind?: string;
      assetId: string;
      url: string;
      hash: string;
      timestamp: number;
    };
    const latestBefore = (await latestBeforeRes.json()) as AssetEvent;
    assert.equal(latestBefore.type, 'asset_updated');
    assert.equal(latestBefore.assetId, 'tideline_heron');
    assert.equal(latestBefore.kind, 'model');
    assert.equal(latestBefore.url, '/dist/props/lantern.glb');
    const primaryRes = await fetch(`${baseUrl}${latestBefore.url}`);
    assert.equal(primaryRes.status, 200);
    assert.equal(primaryRes.headers.get('content-type'), 'model/gltf-binary');
    assert.equal(
      Buffer.from(new Uint8Array(await primaryRes.arrayBuffer()).subarray(0, 4)).toString('ascii'),
      'glTF',
    );
    assert.ok(latestBefore.hash.length > 0 && typeof latestBefore.timestamp === 'number');

    const manifestRes = await fetch(`${baseUrl}/dist/game/manifest.json`);
    assert.equal(manifestRes.status, 200);
    assert.match(manifestRes.headers.get('content-type') ?? '', /application\/json/);
    const glbRel = ((await manifestRes.json()) as { assets: readonly { model?: string }[] })
      .assets[0]?.model;
    assert.ok(glbRel);
    const glbRes = await fetch(`${baseUrl}/dist/game/${glbRel}`);
    assert.equal(glbRes.status, 200);
    assert.equal(glbRes.headers.get('content-type'), 'model/gltf-binary');
    assert.ok((await glbRes.arrayBuffer()).byteLength > 0);

    const preflight = await fetch(`${baseUrl}/dist/game/manifest.json`, {
      method: 'OPTIONS',
      headers: { origin: 'http://127.0.0.1:5173' },
    });
    assert.equal(preflight.status, 204);
    assert.equal(preflight.headers.get('access-control-allow-origin'), 'http://127.0.0.1:5173');
    assert.equal((await fetch(`${baseUrl}/dist/../.ashfoxworkspace`)).status, 404);

    const original = fs.readFileSync(modelPath, 'utf8');
    const events = await readSseUntil<AssetEvent>(
      baseUrl,
      () => fs.writeFileSync(modelPath, `${original}\n// hotreload edit\n`),
      (payload) => payload.type === 'asset_updated',
    );
    const sseEvent = events.find((e) => e.type === 'asset_updated');
    assert.ok(sseEvent, 'Expected SSE asset_updated event after edit');
    assert.equal(sseEvent.assetId, 'tideline_heron');
    assert.equal(sseEvent.kind, 'model');
    assert.notEqual(sseEvent.hash, latestBefore.hash);

    const afterState = (await (await fetch(`${baseUrl}/api/state`)).json()) as {
      revision: number;
      auditDelta: number | null;
    };
    assert.ok(afterState.revision > state.revision);
    assert.ok(typeof afterState.auditDelta === 'number');

    const latestAfter = (await (await fetch(latestUrl)).json()) as AssetEvent;
    assert.equal(latestAfter.hash, sseEvent.hash);
    assert.equal(latestAfter.timestamp, sseEvent.timestamp);

    const sdkBuild = await commandOutput(['build', configPath, '--sdk', 'three', '--json']);
    assert.equal(sdkBuild.status, 0, sdkBuild.stdout + sdkBuild.stderr);
    const createAshfoxRuntime = loadThreeSdk(path.join(wsDir, 'dist/build/sdk'));
    const sdkEvents: AssetEvent[] = [];
    const runtime = createAshfoxRuntime({
      scene: new THREE.Scene(),
      manifestUrl: `${baseUrl}/dist/game/manifest.json`,
      fetchFn: fetch,
    });
    const hrHandle = runtime.enableHotReload({
      devServerUrl: baseUrl,
      onAssetUpdated: (ev: AssetEvent) => sdkEvents.push(ev),
    });
    assert.equal((await hrHandle.refresh())?.hash, latestAfter.hash);
    assert.equal(sdkEvents.length, 1);
    runtime.dispose();
    assert.equal(await hrHandle.refresh(), null);

    const failEvents = await readSseUntil<{ kind?: string; type?: string }>(
      baseUrl,
      () =>
        fs.writeFileSync(
          modelPath,
          `ashfox 1
model tideline_heron {
  resource Skin : surface_contract { chart body { layout = box; coverage = opaque; } material = opaque; }
  surface s: Skin {
    material = opaque;
    texture t {
      background = bg; background_alpha = 255;
      palette { bg = #101014; tone = (#404048, #686874, #90909e); trim = (#24242a, #484854, #707080); }
      chart body { layout = box; fill = tone; pattern border { paint = trim; width = 1px; edges = all; } }
    }
  }
  component Box {
    requires surface skin: Skin;
    geometry { cube body { at = (-2u, 12u, -2u); size = (4u, 4u, 4u); surface = skin.body; } }
  }
  settings { density = 16; forward = north; profile = prop; }
  use b : Box { skin = s; }
}`,
        ),
      (payload) => payload.kind === 'update',
      6,
    );
    assert.equal(
      failEvents.some((e) => e.kind === 'update'),
      true,
    );
    assert.equal(
      failEvents.some((e) => e.type === 'asset_updated'),
      false,
    );

    const errState = (await (await fetch(`${baseUrl}/api/state`)).json()) as {
      ok: boolean;
      diagnostics: readonly { message: string }[];
    };
    assert.equal(errState.ok, false);
    assert.ok(errState.diagnostics.length > 0);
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
  const openerClosed = new Promise<string>((resolve, reject) => {
    reportOpenerClosed = resolve;
    AbortSignal.timeout(30_000).addEventListener(
      'abort',
      () => reject(new Error('Timed out waiting for the browser opener to close')),
      { once: true },
    );
  });
  const launch = mock.method(
    childProcess,
    'spawn',
    (command: string, args: string[], options: SpawnOptions = {}) => {
      if (!options.detached) return spawnProcess(command, args, options);
      const url = args.at(-1);
      assert.ok(url);
      const child = spawnProcess(executable, openerArgs, options);
      child.once('close', () => reportOpenerClosed(url));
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
      stdout.mock.calls.some(
        ({ arguments: [line] }) => line === `Ashfox Dev listening at ${url}\n`,
      ),
    );
    const warnings = stderr.mock.calls
      .map(({ arguments: [line] }) => String(line))
      .filter((line) => line.includes('Warning: Could not open the browser'));
    assert.equal(warnings.length, 1);
    assert.match(warnings[0]!, reason);
    const response = await fetch(`${url}/api/state`, { signal: AbortSignal.timeout(5000) });
    assert.equal(response.status, 200);
    await response.text();
    assert.equal(close.mock.callCount(), 0);
  } finally {
    controller.abort();
    await done.finally(() => [launch, close, stderr, stdout].forEach((spy) => spy.mock.restore()));
  }
  assert.equal(close.mock.callCount(), 1);
};

const readDevAuditScore = (entry: string): Promise<number | null> =>
  withDevCli(entry, async (baseUrl) => {
    const state = (await (await fetch(`${baseUrl}/api/state`)).json()) as {
      entry: string;
      auditScore: number | null;
    };
    assert.equal(state.entry, 'tideline_heron');
    return state.auditScore;
  });

const testDevSelectedAuditScore = async (temp: string): Promise<void> => {
  const devDir = path.join(temp, 'dev-select');
  const wsPath = writeWorkspace(devDir, {
    name: 'dev_select',
    packages: [
      pkgSpec({ name: 'models', root: 'assets/models', entries: ['tideline_heron'] }),
      pkgSpec({ name: 'builds', root: 'assets/structures', entries: ['stone_pad'] }),
    ],
    showcaseCopies: ['models/tideline_heron.ashfox'],
    files: {
      'assets/structures/stone_pad.ashfox':
        'ashfox 1\nstructure stone_pad {\n  size = (5b, 3b, 5b);\n' +
        '  palette { stone = stone_bricks; }\n' +
        '  box { from = (0b, 0b, 0b); to = (4b, 0b, 4b); block = stone; }\n}\n',
    },
  });
  const modelPath = path.join(devDir, 'assets/models/tideline_heron.ashfox');
  const checked = await commandOutput(['check', wsPath, '--json']);
  assert.equal(checked.status, 0, checked.stdout + checked.stderr);
  const first = (
    JSON.parse(checked.stdout) as {
      result: { products: readonly { entry: { entryName: string }; audit?: { score: number } }[] };
    }
  ).result.products[0]!;
  assert.equal(first.entry.entryName, 'stone_pad');
  assert.equal(typeof first.audit?.score, 'number');

  const standalonePath = path.join(temp, 'dev-standalone/tideline_heron.ashfox');
  const canonicalPath = path.join(temp, 'dev-standalone/assets/models/birds/tideline_heron.ashfox');
  for (const dst of [standalonePath, canonicalPath]) {
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    fs.writeFileSync(dst, showcaseSource('models/tideline_heron.ashfox'));
  }
  const expected = await readDevAuditScore(standalonePath);
  assert.equal(typeof expected, 'number');
  assert.equal(await readDevAuditScore(canonicalPath), expected);
  const selected = await readDevAuditScore(modelPath);
  assert.notEqual(selected, Number(first.audit!.score.toFixed(2)));
  assert.equal(selected, expected);
};

void withTempDir('ashfox-hotreload-', async (temp) => {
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
    'hotreload: overhang rejection, SSE asset_updated, latest.json, /dist/ CORS, browser fallback & audit selection passed\n',
  );
}).catch((error: unknown) => {
  process.stderr.write(`${error instanceof Error ? error.stack : String(error)}\n`);
  process.exit(1);
});
