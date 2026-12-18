import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { decodePngBytesRgba } from '@ashfox/engine-core';
import { encodeTransportJson } from '@ashfox/internal-contracts';
import {
  DEFAULT_VIEW,
  resolveWorldObservationLook,
} from '@ashfox/render-core/observation/contract';
import { build, type BuildOptions } from 'esbuild';
import { testCameraResolver } from '../../../../packages/engine-core/tests/support/camera';
import { ChromeRenderer } from '../../src/observe/chrome';
import { prepare, sealObservation } from '../../src/observe/prepare';
import { captureStudio } from '../../src/observe/studioLook';
import { worldIntent } from '../../src/observe/worldView';
import {
  testBardingArmorCapture,
  testBardingFlipbookCapture,
  testKnightArmorCapture,
  testKnightFlipbookCapture,
} from './support/armorcapture';
import {
  captureAxes,
  testDayAxis,
  testNightAxis,
  testSidewalk,
  testVillagePlaza,
} from './support/captureCbd';
import { measureFrame, verifyLitStreet } from './support/nightgrade';
import { inlineBoxSource, testStudioLooks } from './support/studiocapture';
import { verifyTexturePatches, type TexturePatch } from './support/texturegrade';
import { captureWorldFrames } from './support/worldcapture';
import {
  saveWorldCaptureArtifacts,
  streetFile,
  testDistrictLifeShadow,
  testDistrictNpc,
  testDistrictPlaza,
  testMetroNightCaptures,
  testMetroNpc,
} from './support/worldgates';

const root = path.resolve(__dirname, '../../../..');
const cli = path.join(__dirname, '../../dist/ashfox.cjs');
const heron = path.join(root, 'docs/showcase/assets/models/tideline_heron.ashfox');
const gecko = path.join(root, 'docs/showcase/assets/models/climbing_gecko.ashfox');
const dial = path.join(root, 'docs/showcase/assets/sprites/wayfinder_dial.ashfox');
const pavilion = path.join(root, 'docs/showcase/assets/structures/carousel_pavilion.ashfox');
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'ashfox-capture-test-'));

interface RunResult {
  status: number | null;
  signal: NodeJS.Signals | null;
  timedOut: boolean;
  error?: string;
  stdout: Buffer;
  stderr: Buffer;
}
const runAsync = (
  args: string[],
  options: { input?: string; env?: NodeJS.ProcessEnv; timeoutMs?: number } = {},
): Promise<RunResult> =>
  new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [cli, ...args], {
      cwd: temp,
      env: options.env ?? process.env,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    const out: Buffer[] = [],
      err: Buffer[] = [];
    let timedOut = false;
    child.stdout.on('data', (c: Buffer) => out.push(c));
    child.stderr.on('data', (c: Buffer) => err.push(c));
    child.on('error', reject);
    const timeoutMs = options.timeoutMs ?? 180000;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGKILL');
    }, timeoutMs);
    child.on('close', (status, signal) => {
      clearTimeout(timer);
      resolve({
        status,
        signal,
        timedOut,
        error: timedOut ? `timed out after ${timeoutMs}ms` : undefined,
        stdout: Buffer.concat(out),
        stderr: Buffer.concat(err),
      });
    });
    child.stdin.end(options.input);
  });

const png = (bytes: Buffer, width: number, height: number) => {
  assert.ok(bytes.length > 24);
  assert.deepEqual(bytes.subarray(0, 4), Buffer.from([0x89, 0x50, 0x4e, 0x47]));
  assert.deepEqual([bytes.readUInt32BE(16), bytes.readUInt32BE(20)], [width, height]);
};

const countChromaticPixels = (bytes: Buffer, minChroma = 40): number => {
  const decoded = decodePngBytesRgba(bytes);
  assert.ok(decoded);
  let chromatic = 0;
  for (let i = 0; i < decoded.rgba.length; i += 4) {
    if (decoded.rgba[i + 3]! < 16) continue;
    const r = decoded.rgba[i]!,
      g = decoded.rgba[i + 1]!,
      b = decoded.rgba[i + 2]!;
    if (Math.max(r, g, b) - Math.min(r, g, b) >= minChroma) chromatic += 1;
  }
  return chromatic;
};

interface WorldTextureView {
  readonly camPos: readonly [number, number, number];
  readonly lookAt: readonly [number, number, number];
  readonly stage: string;
  readonly fovDeg: number;
  readonly patches: readonly TexturePatch[];
}
const WORLD_TEXTURE_VIEWS: Readonly<Record<string, WorldTextureView>> = {
  road: {
    camPos: [-13, 32.8, -2],
    lookAt: [-18, 33, -13],
    stage: 'noon',
    fovDeg: 72,
    patches: [
      ['grass', 980, 509, 80, 35, 0.6],
      ['cobble road', 224, 590, 110, 40, 0.9],
      ['stone brick wall', 675, 241, 50, 60, 1.3],
      ['timber door', 532, 311, 54, 94, 1.0],
    ],
  },
  barn: {
    camPos: [-2, 33, -1],
    lookAt: [5, 35, -14],
    stage: 'noon',
    fovDeg: 72,
    patches: [
      ['side wall', 560, 359, 50, 36, 0.4],
      ['roof', 521, 175, 50, 60, 1.5],
    ],
  },
  tavern: {
    camPos: [3, 33, 2],
    lookAt: [5, 32, 13],
    stage: 'golden_hour',
    fovDeg: 72,
    patches: [
      ['tavern pillar', 702, 256, 34, 65, 0.2],
      ['stair tread', 468, 405, 65, 33, 0.75],
    ],
  },
};

const testWorldTextures = async (viewName: string): Promise<void> => {
  const { patches, fovDeg, ...view } = WORLD_TEXTURE_VIEWS[viewName]!;
  const [frame] = await captureWorldFrames(
    streetFile('district'),
    ({ product }) => {
      assert.equal(product?.kind, 'world');
      const resolvedLook = product.world.look;
      const resolvedCamera = testCameraResolver().resolve(
        'world_preview',
        resolvedLook.exposureEv,
        { fov: fovDeg },
      );
      return [
        {
          ...view,
          ...worldIntent({ resolvedCamera, resolvedLook }),
          look: resolveWorldObservationLook({}),
          width: 1152,
          height: 720,
        },
      ];
    },
    { atlasAudit: true },
  );
  png(frame!, 1152, 720);
  saveWorldCaptureArtifacts('district', [viewName], [frame!]);
  verifyTexturePatches(frame!, patches);
};

const testTransitCliCaptures = async (): Promise<void> => {
  const source = streetFile('transit');
  const views = {
    overview: { width: 512, height: 512 },
    back_alley: { width: 960, height: 600 },
  } as const;
  await Promise.all(
    (Object.keys(views) as (keyof typeof views)[]).map(async (name) => {
      const result = await runAsync(['render', source, '--view', name], {
        timeoutMs: 180_000,
      });
      assert.equal(result.status, 0, result.stderr.toString());
      assert.equal(result.stderr.length, 0);
      png(result.stdout, views[name].width, views[name].height);
      if (name === 'back_alley') {
        const metrics = measureFrame(result.stdout);
        saveWorldCaptureArtifacts('transit', [name], [result.stdout]);
        verifyLitStreet(metrics, name);
      }
    }),
  );
};

const boxInputJson = (body: string) =>
  JSON.stringify({
    source: inlineBoxSource.replace(/(\}\s*)$/, `  preview v {\n${body}\n  }\n$1`),
    name: 'box_demo.ashfox',
    files: {},
  });

async function withObserver(run: (browser: ChromeRenderer) => Promise<void>) {
  const { SDK_TEXT_LOADERS } = require('../../../../scripts/shared/sdkLibrary') as {
    readonly SDK_TEXT_LOADERS: BuildOptions['loader'];
  };
  const bundle = await build({
    entryPoints: [path.join(root, 'packages/render-core/src/observation/browser.ts')],
    bundle: true,
    platform: 'browser',
    format: 'iife',
    globalName: 'AshfoxObserver',
    loader: SDK_TEXT_LOADERS,
    write: false,
  });
  const g = globalThis as typeof globalThis & {
    ASHFOX_OBSERVER_BUNDLE?: string;
  };
  const prev = g.ASHFOX_OBSERVER_BUNDLE;
  const browser = new ChromeRenderer();
  g.ASHFOX_OBSERVER_BUNDLE = bundle.outputFiles[0]!.text;
  try {
    await browser.start();
    await run(browser);
  } finally {
    if (prev === undefined) delete g.ASHFOX_OBSERVER_BUNDLE;
    else g.ASHFOX_OBSERVER_BUNDLE = prev;
    await browser.close();
  }
}

async function testModelSheetEncodes(browser: ChromeRenderer) {
  const prepared = prepare(sealObservation({ source: inlineBoxSource, name: 'box_demo.ashfox' }));
  assert.ok(prepared.document && prepared.product?.kind === 'model');
  await browser.evaluate(
    `AshfoxObserver.load(${encodeTransportJson({ document: prepared.document, studio: captureStudio(DEFAULT_VIEW, prepared.product.look) })})`,
  );
  for (const sheet of ['flipbook', 'turnaround', 'inspect'] as const) {
    const view = {
      ...DEFAULT_VIEW,
      width: 128,
      height: 96,
      clip: 'idle',
      sheet,
    };
    const reply = (await browser.evaluate(`(async () => {
      const p = HTMLCanvasElement.prototype, toDataURL = p.toDataURL, getContext = p.getContext, pngSizes = [], contexts = new Set();
      p.getContext = function (t, ...o) { const c = getContext.call(this, t, ...o); if (t === 'webgl2' && c) contexts.add(c); return c; };
      p.toDataURL = function (t, ...o) { const d = toDataURL.call(this, t, ...o); if (d.startsWith('data:image/png;')) pngSizes.push([this.width, this.height]); return d; };
      try { const media = await AshfoxObserver.capture(${JSON.stringify(view)}, false); return { ...media, pngSizes, contexts: contexts.size }; }
      finally { p.getContext = getContext; p.toDataURL = toDataURL; }
    })()`)) as {
      mime: string;
      data: string;
      pngSizes: number[][];
      contexts: number;
    };
    assert.equal(reply.contexts, sheet === 'flipbook' ? 1 : 0);
    assert.deepEqual(reply.pngSizes, [[view.width, view.height]], sheet);
    assert.equal(reply.mime, 'image/png');
    png(Buffer.from(reply.data, 'base64'), view.width, view.height);
  }
}

async function testCliGroup() {
  const retired = [
    ['render', heron, '--camera', 'left'],
    ['render', heron, '--gif'],
    ['render', dial, '--scale', '12'],
    ['render', pavilion, '--cutaway', '4'],
    ['render', '--stdin', '--input-format', 'png'],
    ['render', 'fake.png'],
    ['render', dial, '--view', 'nonexistent'],
  ];
  const [gifRes, smokeRes, geckoRes, pavilionRes, retiredRes, badClip, noBrowser] =
    await Promise.all([
      runAsync(['render', '--input-json', '--view', 'v'], {
        input: boxInputJson(
          'kind = gif; mode = turntable; size = (64, 64); duration = 0.5; fps = 2;',
        ),
      }),
      runAsync(['render', '--input-json', '--view', 'v'], {
        input: boxInputJson('camera = left; size = (160, 128); background = checker;'),
      }),
      runAsync(['render', gecko]),
      runAsync(['render', pavilion]),
      Promise.all(retired.map((args) => runAsync(args))),
      runAsync(['render', '--input-json', '--view', 'v'], {
        input: boxInputJson('clip = "nonexistent";'),
      }),
      runAsync(['render', heron], {
        env: { ...process.env, ASHFOX_CHROME_PATH: '/not/a/browser' },
      }),
    ]);
  assert.equal(gifRes.status, 0, gifRes.stderr.toString());
  assert.equal(gifRes.stderr.length, 0);
  assert.match(gifRes.stdout.subarray(0, 6).toString(), /^GIF8[79]a$/);
  assert.deepEqual([gifRes.stdout.readUInt16LE(6), gifRes.stdout.readUInt16LE(8)], [64, 64]);

  assert.equal(smokeRes.status, 0, smokeRes.stderr.toString());
  assert.equal(smokeRes.stderr.length, 0);
  png(smokeRes.stdout, 160, 128);
  const checker = decodePngBytesRgba(smokeRes.stdout);
  assert.ok(checker && countChromaticPixels(smokeRes.stdout, 35) > 200);
  assert.deepEqual(
    [Array.from(checker.rgba.slice(0, 4)), Array.from(checker.rgba.slice(64, 68))],
    [
      [222, 222, 222, 255],
      [188, 188, 188, 255],
    ],
  );
  assert.equal(geckoRes.status, 0, geckoRes.stderr.toString());
  assert.ok(countChromaticPixels(geckoRes.stdout, 40) > 1000);
  assert.equal(pavilionRes.status, 0, pavilionRes.stderr.toString());
  assert.ok(countChromaticPixels(pavilionRes.stdout, 40) > 2000);
  retiredRes.forEach((r, i) => assert.equal(r.status, 2, retired[i]!.join(' ')));
  assert.ok(
    badClip.status !== 0 &&
      badClip.stdout.length === 0 &&
      noBrowser.status !== 0 &&
      noBrowser.stdout.length === 0,
  );

  const longRender = spawn(process.execPath, [cli, 'render', '--input-json', '--view', 'v'], {
    cwd: temp,
    stdio: ['pipe', 'ignore', 'pipe'],
  });
  longRender.stdin.end(boxInputJson('kind = gif; clip = "idle"; duration = 10; fps = 30;'));
  await new Promise((r) => setTimeout(r, 150));
  longRender.kill('SIGINT');
  assert.notEqual(await new Promise<number | null>((r) => longRender.once('exit', r)), 0);
  assert.deepEqual(fs.readdirSync(temp), []);
}

const CAPTURE_GROUP_FILES = require('./captureGroups.json') as Readonly<Record<string, string>>;
const CAPTURE_GROUPS = Object.entries(CAPTURE_GROUP_FILES)
  .filter(([, file]) => file === path.basename(__filename))
  .map(([g]) => g);
const armorTools = { runAsync, png, countChromaticPixels };
const GROUP_TESTS: Readonly<Record<string, () => Promise<void>>> = {
  cli: testCliGroup,
  knight: () => testKnightArmorCapture(armorTools),
  'knight-flipbook': () => testKnightFlipbookCapture(armorTools),
  horse: () => testBardingArmorCapture(armorTools),
  'horse-flipbook': () => testBardingFlipbookCapture(armorTools),
  'model-sheet-encodes': () =>
    withObserver(async (b) => {
      await testModelSheetEncodes(b);
      await testStudioLooks(root, b);
    }),
  'world-road': () => testWorldTextures('road'),
  'world-barn': () => testWorldTextures('barn'),
  'world-tavern': () => testWorldTextures('tavern'),
  'world-atmo-day': () => testDistrictPlaza('day'),
  'world-atmo-night': () => testDistrictPlaza('night'),
  'world-life-shadow': testDistrictLifeShadow,
  'world-npc-closeup': testDistrictNpc,
  metro: testTransitCliCaptures,
  'metro-night': async () => {
    await testMetroNightCaptures();
    const axes = await captureAxes();
    await testDayAxis(axes);
    testNightAxis(axes);
    await testSidewalk();
    await testVillagePlaza();
  },
  'metro-npc-closeup': testMetroNpc,
};

async function main() {
  assert.deepEqual(
    [...CAPTURE_GROUPS].sort(),
    Object.keys(GROUP_TESTS).sort(),
    'captureGroups.json',
  );
  const requested = process.env.ASHFOX_CAPTURE_GROUP;
  const groups = !requested
    ? CAPTURE_GROUPS
    : CAPTURE_GROUPS.includes(requested)
      ? [requested]
      : (() => {
          throw new Error(`Unknown ASHFOX_CAPTURE_GROUP "${requested}"`);
        })();
  for (const group of groups) await GROUP_TESTS[group]!();
  console.log(`capture groups passed: ${groups.join(', ')}`);
}

main()
  .finally(() => fs.rmSync(temp, { recursive: true, force: true }))
  .catch((e) => {
    console.error(e);
    process.exitCode = 1;
  });
