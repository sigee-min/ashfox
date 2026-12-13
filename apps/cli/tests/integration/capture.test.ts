import { inlineBoxSource, testStudioLooks } from './support/studiocapture';
('use strict');
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawn } from 'node:child_process';
import { decodePngBytesRgba } from '@ashfox/engine-core';
import { encodeTransportJson } from '@ashfox/internal-contracts';
import {
  DEFAULT_VIEW,
  resolveWorldObservationLook,
} from '@ashfox/render-core/observation/contract';
import { build, type BuildOptions } from 'esbuild';
import { captureStudio } from '../../src/observe/studioLook';
import { ChromeRenderer } from '../../src/observe/chrome';
import { prepare, sealObservation } from '../../src/observe/prepare';
import {
  testBardingArmorCapture,
  testBardingFlipbookCapture,
  testKnightArmorCapture,
  testKnightFlipbookCapture,
} from './support/armorcapture';
import { captureShowcaseWorld } from './support/showcasecapture';
import { captureWorldFrames } from './support/worldcapture';
import { measureFrame, verifyLitStreet } from './support/nightgrade';
import {
  streetFile,
  saveWorldCaptureArtifacts,
  testMetroNightCaptures,
  testMetroNpc,
  testDistrictLifeShadow,
  testDistrictNpc,
  testDistrictPlaza,
} from './support/worldgates';

const root = path.resolve(__dirname, '../../../..'),
  cli = path.join(__dirname, '../../dist/ashfox.cjs');
const heron = path.join(root, 'docs/showcase/assets/models/tideline_heron.ashfox'),
  gecko = path.join(root, 'docs/showcase/assets/models/climbing_gecko.ashfox'),
  dial = path.join(root, 'docs/showcase/assets/sprites/wayfinder_dial.ashfox'),
  pavilion = path.join(root, 'docs/showcase/assets/structures/carousel_pavilion.ashfox');
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'ashfox-capture-test-'));

interface RunResult {
  status: number | null;
  signal: NodeJS.Signals | null;
  timedOut: boolean;
  error?: string;
  stdout: Buffer;
  stderr: Buffer;
}

const DEFAULT_RENDER_TIMEOUT_MS = 180000;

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
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    let timedOut = false;
    child.stdout.on('data', (chunk: Buffer) => out.push(chunk));
    child.stderr.on('data', (chunk: Buffer) => err.push(chunk));
    child.on('error', reject);
    const timeoutMs = options.timeoutMs ?? DEFAULT_RENDER_TIMEOUT_MS;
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
  assert.ok(bytes.length > 24, 'PNG output must be non-empty');
  assert.deepEqual(bytes.subarray(0, 4), Buffer.from([0x89, 0x50, 0x4e, 0x47]));
  assert.equal(bytes.readUInt32BE(16), width);
  assert.equal(bytes.readUInt32BE(20), height);
};

const countChromaticPixels = (bytes: Buffer, minChroma = 40): number => {
  const decoded = decodePngBytesRgba(bytes);
  assert.ok(decoded, 'rendered PNG must decode to RGBA');
  const { rgba } = decoded;
  let chromatic = 0;
  for (let i = 0; i < rgba.length; i += 4) {
    if (rgba[i + 3]! < 16) continue;
    const r = rgba[i]!;
    const g = rgba[i + 1]!;
    const b = rgba[i + 2]!;
    if (Math.max(r, g, b) - Math.min(r, g, b) >= minChroma) chromatic += 1;
  }
  return chromatic;
};

type TexturePatch = readonly [
  label: string,
  x: number,
  y: number,
  width: number,
  height: number,
  minDelta: number,
];

const verifyTexturePatches = (frame: Buffer, patches: readonly TexturePatch[]): void => {
  const image = decodePngBytesRgba(frame);
  assert.ok(image);
  for (const [label, x, y, width, height, minDelta] of patches) {
    let delta = 0;
    for (let row = y; row < y + height; row += 1) {
      for (let col = x; col < x + width - 1; col += 1) {
        const offset = (row * image.width + col) * 4;
        for (let channel = 0; channel < 3; channel += 1) {
          delta += Math.abs(image.rgba[offset + channel]! - image.rgba[offset + channel + 4]!);
        }
      }
    }
    const meanDelta = delta / ((width - 1) * height * 3);
    assert.ok(meanDelta > minDelta, `${label} lost texture detail (mean pixel delta ${meanDelta})`);
  }
};

interface WorldTextureView {
  readonly camPos: readonly [number, number, number];
  readonly lookAt: readonly [number, number, number];
  readonly stage: string;
  readonly fovDeg: number;
  readonly patches: readonly TexturePatch[];
}

// District texture-detail views, one capture group each (`world-<view>`).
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

/** Renders one District view in-process. */
const testWorldTextures = async (viewName: string): Promise<void> => {
  const { patches, ...view } = WORLD_TEXTURE_VIEWS[viewName]!;
  const source = streetFile('district');
  const [frame] = await captureWorldFrames(
    source,
    () => [
      {
        ...view,
        look: resolveWorldObservationLook({}),
        width: 1152,
        height: 720,
      },
    ],
    { atlasAudit: true },
  );
  png(frame!, 1152, 720);
  saveWorldCaptureArtifacts('district', [viewName], [frame!]);
  verifyTexturePatches(frame!, patches);
};

const METRO_CLI_VIEWS = {
  overview: { width: 512, height: 512 },
  back_alley: { width: 960, height: 600 },
} as const;

/** Renders the overview and back alley through `ashfox render` concurrently. */
const testTransitCliCaptures = async (): Promise<void> => {
  const source = streetFile('transit');
  const runView = async (name: keyof typeof METRO_CLI_VIEWS) => {
    const result = await runAsync(['render', source, '--view', name], {
      timeoutMs: 180_000,
    });
    assert.equal(result.status, 0, `${name} CLI render failed: ${result.stderr.toString()}`);
    assert.equal(result.stderr.length, 0, `${name} CLI render emitted stderr`);
    png(result.stdout, METRO_CLI_VIEWS[name].width, METRO_CLI_VIEWS[name].height);
    const metrics = measureFrame(result.stdout);
    if (name === 'back_alley') {
      saveWorldCaptureArtifacts('transit', [name], [result.stdout]);
      console.log('Metro golden-hour street metrics', metrics);
      verifyLitStreet(metrics, name);
    }
  };
  await Promise.all(
    (Object.keys(METRO_CLI_VIEWS) as (keyof typeof METRO_CLI_VIEWS)[]).map(runView),
  );
};

const boxInputJson = (body: string) =>
  JSON.stringify({
    source: inlineBoxSource.replace(/(\}\s*)$/, `  preview v {\n${body}\n  }\n$1`),
    name: 'box_demo.ashfox',
    files: {},
  });

async function withObserver(test: (browser: ChromeRenderer) => Promise<void>) {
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
  const globals = globalThis as typeof globalThis & {
    ASHFOX_OBSERVER_BUNDLE?: string;
  };
  const previousBundle = globals.ASHFOX_OBSERVER_BUNDLE;
  const browser = new ChromeRenderer();
  globals.ASHFOX_OBSERVER_BUNDLE = bundle.outputFiles[0]!.text;
  try {
    await browser.start();
    await test(browser);
  } finally {
    if (previousBundle === undefined) delete globals.ASHFOX_OBSERVER_BUNDLE;
    else globals.ASHFOX_OBSERVER_BUNDLE = previousBundle;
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
        const prototype = HTMLCanvasElement.prototype;
        const toDataURL = prototype.toDataURL;
        const pngSizes = [];
        const getContext = prototype.getContext;
        const contexts = new Set();
        prototype.getContext = function (type, ...options) {
          const context = getContext.call(this, type, ...options);
          if (type === 'webgl2' && context) contexts.add(context);
          return context;
        };
        prototype.toDataURL = function (type, ...options) {
          const data = toDataURL.call(this, type, ...options);
          if (data.startsWith('data:image/png;')) pngSizes.push([this.width, this.height]);
          return data;
        };
        try {
          const media = await AshfoxObserver.capture(${JSON.stringify(view)}, false);
          return { ...media, pngSizes, contexts: contexts.size };
        } finally {
          prototype.getContext = getContext;
          prototype.toDataURL = toDataURL;
        }
      })()`)) as { mime: string; data: string; pngSizes: number[][]; contexts: number };
    assert.equal(reply.contexts, sheet === 'flipbook' ? 1 : 0, 'reuse the loaded model renderer');
    assert.deepEqual(reply.pngSizes, [[view.width, view.height]], sheet);
    assert.equal(reply.mime, 'image/png');
    png(Buffer.from(reply.data, 'base64'), view.width, view.height);
  }
}

async function testGifRender() {
  const gifResult = await runAsync(['render', '--input-json', '--view', 'v'], {
    input: boxInputJson(
      'kind = gif; mode = turntable; width = 64; height = 64; duration = 0.5; fps = 2;',
    ),
  });
  assert.equal(gifResult.status, 0, gifResult.stderr.toString());
  assert.equal(gifResult.stderr.length, 0);
  assert.match(gifResult.stdout.subarray(0, 6).toString(), /^GIF8[79]a$/);
  assert.equal(gifResult.stdout.readUInt16LE(6), 64);
  assert.equal(gifResult.stdout.readUInt16LE(8), 64);
}

function checkBoxRender(bytes: Buffer) {
  png(bytes, 160, 128);
  const checker = decodePngBytesRgba(bytes);
  assert.ok(checker);
  assert.deepEqual(Array.from(checker.rgba.slice(0, 4)), [222, 222, 222, 255]);
  assert.deepEqual(Array.from(checker.rgba.slice(64, 68)), [188, 188, 188, 255]);
  assert.ok(
    countChromaticPixels(bytes, 35) > 200,
    'inline model render must display embedded GLB albedo textures, not monochrome clay',
  );
}

async function testCliRenders() {
  const retiredCases = [
    ['render', heron, '--camera', 'left'],
    ['render', heron, '--gif'],
    ['render', dial, '--scale', '12'],
    ['render', pavilion, '--cutaway', '4'],
    ['render', '--stdin', '--input-format', 'png'],
    ['render', 'fake.png'],
    ['render', dial, '--view', 'nonexistent'],
  ];

  const [smokeResult, geckoResult, pavilionResult, retiredResults, badClip, noBrowser] =
    await Promise.all([
      runAsync(['render', '--input-json', '--view', 'v'], {
        input: boxInputJson('camera = left; width = 160; height = 128; background = checker;'),
      }),
      runAsync(['render', gecko]),
      runAsync(['render', pavilion]),
      Promise.all(retiredCases.map((args) => runAsync(args))),
      runAsync(['render', '--input-json', '--view', 'v'], {
        input: boxInputJson('clip = "nonexistent";'),
      }),
      runAsync(['render', heron], {
        env: { ...process.env, ASHFOX_CHROME_PATH: '/not/a/browser' },
      }),
    ]);

  assert.equal(smokeResult.status, 0, smokeResult.stderr.toString());
  assert.equal(smokeResult.stderr.length, 0);
  checkBoxRender(smokeResult.stdout);

  assert.equal(geckoResult.status, 0, geckoResult.stderr.toString());
  assert.ok(
    countChromaticPixels(geckoResult.stdout, 40) > 1000,
    'climbing_gecko render must display richly colored GLB textures, not white clay',
  );

  assert.equal(pavilionResult.status, 0, pavilionResult.stderr.toString());
  assert.ok(
    countChromaticPixels(pavilionResult.stdout, 40) > 2000,
    'carousel_pavilion render must display richly colored LOD0 textures without untextured LOD2 shell ghosting',
  );

  retiredResults.forEach((result, idx) => {
    assert.equal(result.status, 2, `${retiredCases[idx].join(' ')} must exit 2`);
  });

  assert.notEqual(badClip.status, 0);
  assert.equal(badClip.stdout.length, 0);

  assert.notEqual(noBrowser.status, 0);
  assert.equal(noBrowser.stdout.length, 0);
}

async function testCliCancellation() {
  // SIGINT abort cleanup check.
  const longRender = spawn(process.execPath, [cli, 'render', '--input-json', '--view', 'v'], {
    cwd: temp,
    stdio: ['pipe', 'ignore', 'pipe'],
  });
  longRender.stdin.end(boxInputJson('kind = gif; clip = "idle"; duration = 10; fps = 30;'));
  await new Promise((resolve) => setTimeout(resolve, 150));
  longRender.kill('SIGINT');
  const cancelCode = await new Promise<number | null>((resolve) =>
    longRender.once('exit', (code) => resolve(code)),
  );
  assert.notEqual(cancelCode, 0);

  assert.deepEqual(fs.readdirSync(temp), [], 'No implicit asset files or workspace');
}

// CI runs one capture group per shard through ASHFOX_CAPTURE_GROUP; unset runs every group.
const CAPTURE_GROUP_FILES = require('./captureGroups.json') as Readonly<Record<string, string>>;
const CAPTURE_GROUPS = Object.entries(CAPTURE_GROUP_FILES)
  .filter(([, file]) => file === path.basename(__filename))
  .map(([group]) => group);
const armorTools = { runAsync, png, countChromaticPixels };
const GROUP_TESTS: Readonly<Record<string, () => Promise<void>>> = {
  cli: async () => {
    await testGifRender();
    await testCliRenders();
    await testCliCancellation();
  },
  knight: () => testKnightArmorCapture(armorTools),
  'knight-flipbook': () => testKnightFlipbookCapture(armorTools),
  horse: () => testBardingArmorCapture(armorTools),
  'horse-flipbook': () => testBardingFlipbookCapture(armorTools),
  'model-sheet-encodes': () =>
    withObserver(async (browser) => {
      await testModelSheetEncodes(browser);
      await testStudioLooks(root, browser);
    }),
  'showcase-1': () => captureShowcaseWorld(1, 5),
  'showcase-2': () => captureShowcaseWorld(2, 5, 160),
  'showcase-3': () => captureShowcaseWorld(3, 5),
  'showcase-4': () => captureShowcaseWorld(4, 5),
  'showcase-5': () => captureShowcaseWorld(5, 5),
  'world-road': () => testWorldTextures('road'),
  'world-barn': () => testWorldTextures('barn'),
  'world-tavern': () => testWorldTextures('tavern'),
  'world-atmo-day': () => testDistrictPlaza('day'),
  'world-atmo-night': () => testDistrictPlaza('night'),
  'world-life-shadow': testDistrictLifeShadow,
  'world-npc-closeup': testDistrictNpc,
  metro: testTransitCliCaptures,
  'metro-night': testMetroNightCaptures,
  'metro-npc-closeup': testMetroNpc,
};

const selectCaptureGroups = (): readonly string[] => {
  assert.deepEqual(
    [...CAPTURE_GROUPS].sort(),
    Object.keys(GROUP_TESTS).sort(),
    'captureGroups.json',
  );
  const requested = process.env.ASHFOX_CAPTURE_GROUP;
  if (!requested) return CAPTURE_GROUPS;
  if (!CAPTURE_GROUPS.includes(requested)) {
    const expected = CAPTURE_GROUPS.join('|');
    throw new Error(`Unknown ASHFOX_CAPTURE_GROUP "${requested}"; expected ${expected}`);
  }
  return [requested];
};

async function main() {
  const groups = selectCaptureGroups();
  for (const group of groups) await GROUP_TESTS[group]!();
  console.log(`capture groups passed: ${groups.join(', ')}`);
}

main()
  .finally(() => fs.rmSync(temp, { recursive: true, force: true }))
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
