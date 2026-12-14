import assert from 'node:assert/strict';
import childProcess, { spawn, spawnSync, type SpawnOptions } from 'node:child_process';
import fs from 'node:fs';
import { Server } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { mock } from 'node:test';
import {
  decodeVorbis,
  readGameAssetManifest,
  readSnapshot,
  readVorbisComments,
} from '@ashfox/asset-build';
import { runDevCommand } from '../../src/dev/cli';

const root = path.resolve(__dirname, '../../../..');
const cli = path.join(root, 'apps/cli/dist/ashfox.cjs');

const runCli = (args: string[]) =>
  spawnSync(process.execPath, [cli, ...args], {
    encoding: 'utf8',
    timeout: 120000,
  });

const testCliHints = (temp: string): void => {
  const badSprite = path.join(temp, 'bad.ashfox');
  fs.writeFileSync(
    badSprite,
    'ashfox 1\nsprite bad {\n  canvs = (16, 16);\n  rect r { from = (0px, 0px); to = (16px, 16px); color = #ffffff; }\n}\n',
  );
  const textRun = runCli(['check', badSprite]);
  assert.notEqual(textRun.status, 0);
  assert.match(textRun.stderr, /Did you mean "canvas"\?/);
  assert.match(textRun.stderr, /Hint: run 'ashfox docs sprite'/);

  const jsonRun = runCli(['check', badSprite, '--json']);
  assert.notEqual(jsonRun.status, 0);
  const parsed = JSON.parse(jsonRun.stdout) as {
    ok: boolean;
    diagnostics: readonly { code: string; message: string; hint?: string }[];
  };
  assert.equal(parsed.ok, false);
  assert.ok(parsed.diagnostics.length > 0);
  assert.equal(parsed.diagnostics[0]!.hint, "Hint: run 'ashfox docs sprite'");
};

const testGaplessOggLoop = async (temp: string): Promise<void> => {
  const loopDir = path.join(temp, 'ogg-loop');
  fs.mkdirSync(loopDir, { recursive: true });
  const soundPath = path.join(loopDir, 'wind_tunnel.ashfox');
  fs.copyFileSync(path.join(root, 'docs/showcase/assets/sounds/wind_tunnel.ashfox'), soundPath);
  const baseConfig = readSnapshot(soundPath).config;
  const configPath = path.join(loopDir, '.ashfoxworkspace');
  fs.writeFileSync(
    configPath,
    JSON.stringify({
      ...baseConfig,
      packs: [
        {
          name: 'game',
          format: 'game_assets',
          directory: 'dist/game',
          archive: false,
          audio: 'ogg',
          unitsPerMeter: 16,
          pixelsPerUnit: 16,
          spriteFilter: 'nearest',
          assets: [{ id: 'sfx.fire', source: 'wind_tunnel', path: 'sounds/fire' }],
        },
      ],
    }),
  );

  const built = runCli(['build', configPath, '--json']);
  assert.equal(built.status, 0, built.stdout + built.stderr);
  const envelope = JSON.parse(built.stdout) as { result: { bundlePath: string } };
  const manifestPath = path.join(envelope.result.bundlePath, 'assets/game/game-assets/assets.json');
  const manifest = readGameAssetManifest(JSON.parse(fs.readFileSync(manifestPath, 'utf8')));
  const sound = manifest.assets[0];
  assert.ok(sound && sound.kind === 'sound');
  assert.equal(sound.codec, 'ogg');
  for (const variant of sound.variants) {
    assert.equal(variant.sampleRate, 48000);
    assert.equal(variant.playback.kind, 'loop');
    assert.equal(variant.playback.kind === 'loop' ? variant.playback.startFrame : -1, 0);
    assert.equal(variant.playback.kind === 'loop' ? variant.playback.endFrame : -1, 174720);
    const oggBytes = fs.readFileSync(
      path.join(envelope.result.bundlePath, 'assets/game/game-assets', variant.file),
    );
    const comments = readVorbisComments(oggBytes);
    assert.equal(comments.LOOPSTART, '0');
    assert.equal(comments.LOOPLENGTH, '174720');
    const decoded = await decodeVorbis(oggBytes);
    assert.equal(decoded.channels, variant.channels);
    assert.ok(decoded.samples.length > 0);
  }
};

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

const testDevWatchAndInspect = async (temp: string): Promise<void> => {
  const devDir = path.join(temp, 'dev-watch');
  fs.mkdirSync(devDir, { recursive: true });
  const modelPath = path.join(devDir, 'tideline_heron.ashfox');
  fs.copyFileSync(path.join(root, 'docs/showcase/assets/models/tideline_heron.ashfox'), modelPath);
  const child = spawn(process.execPath, [cli, 'dev', modelPath, '--port', '0', '--no-open'], {
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let aborted = false;
  try {
    const baseUrl = await waitForUrl(child);
    const htmlRes = await fetch(baseUrl);
    assert.equal(htmlRes.status, 200);
    assert.match(await htmlRes.text(), /Ashfox Dev/);

    const stateRes = await fetch(`${baseUrl}/api/state`);
    assert.equal(stateRes.status, 200);
    const state = (await stateRes.json()) as {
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

    const inspectRes = await fetch(`${baseUrl}/api/inspect`);
    assert.equal(inspectRes.status, 200);
    const inspectJson = (await inspectRes.json()) as {
      refs: readonly {
        symbol: string;
        sourceRef: string;
        position?: readonly number[];
        dims?: readonly number[];
      }[];
    };
    assert.ok(inspectJson.refs.some((r) => r.sourceRef.includes('tideline_heron.ashfox:')));
    assert.ok(inspectJson.refs.some((r) => Boolean(r.position && r.dims)));

    const sseAbort = new AbortController();
    const sseRes = await fetch(`${baseUrl}/events`, { signal: sseAbort.signal });
    assert.equal(sseRes.status, 200);
    const reader = sseRes.body!.getReader();
    const decoder = new TextDecoder();

    const first = await reader.read();
    assert.match(decoder.decode(first.value), /ready/);

    const original = fs.readFileSync(modelPath, 'utf8');
    fs.writeFileSync(modelPath, `${original}\n// live reload edit\n`);

    let updatedRevision = state.revision;
    for (let i = 0; i < 6; i++) {
      const next = await reader.read();
      const text = decoder.decode(next.value ?? new Uint8Array());
      if (text.includes('"kind":"update"')) {
        const afterRes = await fetch(`${baseUrl}/api/state`);
        const after = (await afterRes.json()) as { revision: number; auditDelta: number | null };
        updatedRevision = after.revision;
        assert.ok(typeof after.auditDelta === 'number');
        break;
      }
    }
    sseAbort.abort();
    assert.ok(updatedRevision > state.revision);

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
  const done = runDevCommand(['dev', modelPath, '--port', '0'], cli, controller.signal);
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

const readDevAuditScore = async (entry: string): Promise<number | null> => {
  const child = spawn(process.execPath, [cli, 'dev', entry, '--port', '0', '--no-open'], {
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  try {
    const baseUrl = await waitForUrl(child);
    const state = (await (await fetch(`${baseUrl}/api/state`)).json()) as {
      entry: string;
      auditScore: number | null;
    };
    assert.equal(state.entry, 'tideline_heron');
    return state.auditScore;
  } finally {
    await new Promise<void>((resolve) => {
      child.once('exit', () => resolve());
      child.kill('SIGTERM');
    });
  }
};

const testDevSelectedAuditScore = async (temp: string): Promise<void> => {
  const devDir = path.join(temp, 'dev-select');
  fs.mkdirSync(path.join(devDir, 'assets/models'), { recursive: true });
  fs.mkdirSync(path.join(devDir, 'assets/structures'), { recursive: true });
  const modelPath = path.join(devDir, 'assets/models/tideline_heron.ashfox');
  fs.copyFileSync(path.join(root, 'docs/showcase/assets/models/tideline_heron.ashfox'), modelPath);
  fs.writeFileSync(
    path.join(devDir, 'assets/structures/stone_pad.ashfox'),
    'ashfox 1\nstructure stone_pad {\n  size = (5b, 3b, 5b);\n  data_version = 3955;\n' +
      '  palette { stone = "minecraft:stone_bricks"; }\n' +
      '  box { from = (0b, 0b, 0b); to = (4b, 0b, 4b); block = stone; }\n}\n',
  );
  const pkg = (name: string, dir: string, entry: string) => ({
    name,
    root: `assets/${dir}`,
    manifest: {
      format: 'ashfox-package',
      version: 1,
      entries: [{ name: entry, path: `${entry}.ashfox` }],
      modules: [],
      dependencies: [],
    },
  });
  fs.writeFileSync(
    path.join(devDir, '.ashfoxworkspace'),
    JSON.stringify({
      format: 'ashfox-workspace',
      version: 1,
      name: 'dev_select',
      packages: [
        pkg('models', 'models', 'tideline_heron'),
        pkg('builds', 'structures', 'stone_pad'),
      ],
      include: ['assets/**/*.ashfox'],
      ignore: [],
      build: { directory: 'dist/build' },
      exports: [],
    }),
  );
  const checked = runCli(['check', path.join(devDir, '.ashfoxworkspace'), '--json']);
  assert.equal(checked.status, 0, checked.stdout + checked.stderr);
  const first = (
    JSON.parse(checked.stdout) as {
      result: { products: readonly { entry: { entryName: string }; audit?: { score: number } }[] };
    }
  ).result.products[0]!;
  assert.equal(first.entry.entryName, 'stone_pad');
  assert.equal(typeof first.audit?.score, 'number');

  const standaloneDir = path.join(temp, 'dev-standalone');
  fs.mkdirSync(standaloneDir, { recursive: true });
  const standalonePath = path.join(standaloneDir, 'tideline_heron.ashfox');
  fs.copyFileSync(modelPath, standalonePath);
  const expected = await readDevAuditScore(standalonePath);
  assert.equal(typeof expected, 'number');
  const canonicalPath = path.join(standaloneDir, 'assets/models/birds/tideline_heron.ashfox');
  fs.mkdirSync(path.dirname(canonicalPath), { recursive: true });
  fs.copyFileSync(modelPath, canonicalPath);
  assert.equal(await readDevAuditScore(canonicalPath), expected);
  const selected = await readDevAuditScore(modelPath);
  assert.notEqual(selected, Number(first.audit!.score.toFixed(2)));
  assert.equal(selected, expected);
};

const main = async (): Promise<void> => {
  const temp = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'ashfox-dxdev-'));
  try {
    testCliHints(temp);
    await testGaplessOggLoop(temp);
    await testDevWatchAndInspect(temp);
    Object.assign(globalThis, { ASHFOX_DEV_VIEWER_BUNDLE: '' });
    const modelPath = path.join(temp, 'tideline_heron.ashfox');
    fs.copyFileSync(
      path.join(root, 'docs/showcase/assets/models/tideline_heron.ashfox'),
      modelPath,
    );
    await testDevBrowserFailure(modelPath, path.join(temp, 'missing-browser'), [], /ENOENT/);
    await testDevBrowserFailure(
      modelPath,
      process.execPath,
      ['-e', 'process.exit(1)'],
      /exit code 1/,
    );
    await testDevSelectedAuditScore(temp);
    process.stdout.write(
      'dxdev: hints, gapless OGG loops, live dev watch, and browser failure handling passed\n',
    );
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
};

void main();
