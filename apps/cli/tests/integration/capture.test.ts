'use strict';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawn } from 'node:child_process';
import { decodePngBytesRgba } from '@ashfox/engine-core';
import { encodeTransportJson } from '@ashfox/internal-contracts';
import { DEFAULT_VIEW } from '@ashfox/render-core/observation/contract';
import { build, type BuildOptions } from 'esbuild';
import { ChromeRenderer } from '../../src/observe/chrome';
import { prepare, sealObservation } from '../../src/observe/prepare';
import {
  testBardingArmorCapture,
  testBardingFlipbookCapture,
  testKnightArmorCapture,
  testKnightFlipbookCapture,
} from './support/armorcapture';
import { captureWorldFrames, declaredWorldShot, type WorldShot } from './support/worldcapture';
import { measureFrame, verifyNightGrade } from './support/nightgrade';

const root = path.resolve(__dirname, '../../../..'),
  cli = path.join(__dirname, '../../dist/ashfox.cjs');
const fox = path.join(root, 'showcase/assets/models/red_fox.ashfox'),
  berryThicket = path.join(root, 'showcase/assets/models/berry_thicket.ashfox'),
  sword = path.join(root, 'showcase/assets/sprites/iron_sword.ashfox'),
  cottage = path.join(root, 'showcase/assets/structures/tavern.ashfox');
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

// Thornhold texture-detail views, one capture group each (`world-<view>`).
const WORLD_TEXTURE_VIEWS: Readonly<Record<string, WorldTextureView>> = {
  road: {
    camPos: [-34, 41.8, -25.5],
    lookAt: [-10, 42.2, -25],
    stage: 'noon',
    fovDeg: 72,
    patches: [
      ['cobble road', 520, 600, 110, 40, 0.9],
      ['stone brick wall', 30, 230, 50, 60, 1.3],
      ['timber post', 110, 230, 80, 120, 1.0],
    ],
  },
  barn: {
    camPos: [9, 41.8, -72],
    lookAt: [17, 43, -53],
    stage: 'noon',
    fovDeg: 72,
    patches: [
      ['grass', 780, 560, 80, 35, 0.6],
      ['barn infill', 560, 325, 50, 36, 0.4],
      ['roof', 665, 130, 50, 60, 1.5],
    ],
  },
  tavern: {
    camPos: [18.2, 42.65, -24.3],
    lookAt: [23.9, 41.65, -35],
    stage: 'golden_hour',
    fovDeg: 72,
    patches: [
      ['tavern pillar', 500, 270, 50, 65, 0.2],
      ['stair tread', 920, 479, 65, 33, 0.75],
    ],
  },
};

// Same plaza framing and aspect for both stages; a smaller raster bounds capture-unit cost.
const PLAZA_SHOT = {
  camPos: [-34, 42.3, -25.5],
  lookAt: [0, 41.6, -28],
  fovDeg: 64,
  width: 640,
  height: 400,
} as const satisfies WorldShot;

/** Renders one Thornhold view in-process; the `road` group also audits life shadows. */
const testWorldTextures = async (viewName: string): Promise<void> => {
  const { patches, ...view } = WORLD_TEXTURE_VIEWS[viewName]!;
  const source = path.join(root, 'showcase/assets/worlds/thornhold_basin.ashfox');
  const [frame] = await captureWorldFrames(source, () => [{ ...view, width: 1152, height: 720 }], {
    atlasAudit: true,
    lifeShadow: viewName === 'road',
  });
  png(frame!, 1152, 720);
  verifyTexturePatches(frame!, patches);
};

/** Compare identical framing and one world build, with no dependency on new authored previews. */
const testThornholdNightGrade = async (): Promise<void> => {
  const source = path.join(root, 'showcase/assets/worlds/thornhold_basin.ashfox');
  const [day, night] = await captureWorldFrames(source, () => [
    { ...PLAZA_SHOT, stage: 'noon' },
    { ...PLAZA_SHOT, stage: 'night' },
  ]);
  png(day!, PLAZA_SHOT.width, PLAZA_SHOT.height);
  png(night!, PLAZA_SHOT.width, PLAZA_SHOT.height);
  verifyNightGrade(measureFrame(day!), measureFrame(night!), 'Thornhold plaza');
};

/** Measured night_neon baseline: 5790 leaf px; the floor keeps 60% of it. */
const MIN_STREET_TREE_LEAF_PX = 3500;

const METRO_SOURCE = path.join(root, 'showcase/assets/worlds/metro_crossing.ashfox');
const METRO_CLI_VIEWS = {
  overview: { width: 512, height: 512 },
  back_alley: { width: 960, height: 600 },
} as const;

/** Renders the overview and back alley through `ashfox render` concurrently. */
const testMetroCrossingCliCaptures = async (): Promise<void> => {
  const runView = async (name: keyof typeof METRO_CLI_VIEWS) => {
    const result = await runAsync(['render', METRO_SOURCE, '--view', name], {
      timeoutMs: 180_000,
    });
    assert.equal(result.status, 0, `${name} CLI render failed: ${result.stderr.toString()}`);
    assert.equal(result.stderr.length, 0, `${name} CLI render emitted stderr`);
    png(result.stdout, METRO_CLI_VIEWS[name].width, METRO_CLI_VIEWS[name].height);
    measureFrame(result.stdout);
  };
  await Promise.all(
    (Object.keys(METRO_CLI_VIEWS) as (keyof typeof METRO_CLI_VIEWS)[]).map(runView),
  );
};

/**
 * Renders the declared day_avenue and night_neon views from one Metro Crossing build, so
 * the night frame is compared against the day frame of the same build.
 */
const testMetroNightCaptures = async (): Promise<void> => {
  const [day, night] = (
    await captureWorldFrames(METRO_SOURCE, (prepared) =>
      ['day_avenue', 'night_neon'].map((name) => declaredWorldShot(prepared, name)),
    )
  ).map((frame) => {
    png(frame, 960, 600);
    return measureFrame(frame);
  });
  verifyNightGrade(day!, night!, 'Metro avenue/night neon');
  assert.ok(
    night!.neonPx > 120,
    `night_neon must contain saturated emissive neon/headlight pixels (got ${night!.neonPx})`,
  );
  assert.ok(
    night!.leafPx >= MIN_STREET_TREE_LEAF_PX,
    `night_neon street-tree crop must show the catalog urban_street_tree canopy (got ${night!.leafPx} leaf px)`,
  );
};

const inlineBoxSource = `ashfox 1
model box_demo {
  rig contract Rig { joint root { parent = none; role = root; channels = rotation; } }
  skeleton Skel implements Rig { bind root { parent_origin = (0u, 0u, 0u); } }
  surface contract Surf { chart body box { coverage = opaque; } material = opaque; }
  surface coat: Surf {
    material = opaque;
    texture atlas {
      density = 2;
      background = bg; background_alpha = 255;
      palette { bg = #101014; tone = (#7a5230, #9a6e44, #bc8e60); }
      chart body box { fill = tone; }
    }
  }
  component Box {
    requires rig skeleton: Rig;
    requires surface skin: Surf;
    bind bone root to skeleton.root;
    geometry { bone root { cube body { origin = (-4u, 0u, -4u); size = (8u, 8u, 8u); surface = skin.body; } } }
  }
  motion idle for Rig {
    duration = 10s; fps = 30; loop = loop; rest_relative = true;
    track root.rotation { key 0s = (0deg, 0deg, 0deg) smooth; key 5s = (0deg, 180deg, 0deg) linear; key 10s = (0deg, 360deg, 0deg) linear; }
  }
  settings { density = 16; forward = north; profile = prop; }
  skeleton = Skel;
  motions = [idle];
  use Box as model { skeleton = Rig; skin = coat; }
}
`;

const boxInputJson = (body: string) =>
  JSON.stringify({
    source: inlineBoxSource.replace(/(\}\s*)$/, `  preview v {\n${body}\n  }\n$1`),
    name: 'box_demo.ashfox',
    files: {},
  });

async function testModelSheetEncodes() {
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
  const prepared = prepare(sealObservation({ source: inlineBoxSource, name: 'box_demo.ashfox' }));
  assert.ok(prepared.document);
  const globals = globalThis as typeof globalThis & { ASHFOX_OBSERVER_BUNDLE?: string };
  const previousBundle = globals.ASHFOX_OBSERVER_BUNDLE;
  const browser = new ChromeRenderer();
  globals.ASHFOX_OBSERVER_BUNDLE = bundle.outputFiles[0]!.text;
  try {
    await browser.start();
    await browser.evaluate(
      `AshfoxObserver.load(${encodeTransportJson({ document: prepared.document })})`,
    );
    for (const sheet of ['flipbook', 'turnaround', 'inspect'] as const) {
      const view = { ...DEFAULT_VIEW, width: 128, height: 96, clip: 'idle', sheet };
      const reply = (await browser.evaluate(`(async () => {
        const prototype = HTMLCanvasElement.prototype;
        const toDataURL = prototype.toDataURL;
        const pngSizes = [];
        prototype.toDataURL = function (type, ...options) {
          const data = toDataURL.call(this, type, ...options);
          if (data.startsWith('data:image/png;')) pngSizes.push([this.width, this.height]);
          return data;
        };
        try {
          const media = await AshfoxObserver.capture(${JSON.stringify(view)}, false);
          return { ...media, pngSizes };
        } finally {
          prototype.toDataURL = toDataURL;
        }
      })()`)) as { mime: string; data: string; pngSizes: number[][] };
      assert.deepEqual(reply.pngSizes, [[view.width, view.height]], sheet);
      assert.equal(reply.mime, 'image/png');
      png(Buffer.from(reply.data, 'base64'), view.width, view.height);
    }
  } finally {
    if (previousBundle === undefined) delete globals.ASHFOX_OBSERVER_BUNDLE;
    else globals.ASHFOX_OBSERVER_BUNDLE = previousBundle;
    await browser.close();
  }
}

async function testCliRenders() {
  // Single minimal CDP pipe smoke + pure-Node CLI validation checks in parallel.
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

  const retiredCases = [
    ['render', fox, '--camera', 'left'],
    ['render', fox, '--gif'],
    ['render', sword, '--scale', '12'],
    ['render', cottage, '--cutaway', '4'],
    ['render', '--stdin', '--input-format', 'png'],
    ['render', 'fake.png'],
    ['render', sword, '--view', 'nonexistent'],
  ];

  const [smokeResult, berryResult, tavernResult, retiredResults, badClip, noBrowser] =
    await Promise.all([
      runAsync(['render', '--input-json', '--view', 'v'], {
        input: boxInputJson('camera = left; width = 160; height = 128;'),
      }),
      runAsync(['render', berryThicket]),
      runAsync(['render', cottage]),
      Promise.all(retiredCases.map((args) => runAsync(args))),
      runAsync(['render', '--input-json', '--view', 'v'], {
        input: boxInputJson('clip = "nonexistent";'),
      }),
      runAsync(['render', fox], {
        env: { ...process.env, ASHFOX_CHROME_PATH: '/not/a/browser' },
      }),
    ]);

  assert.equal(smokeResult.status, 0, smokeResult.stderr.toString());
  assert.equal(smokeResult.stderr.length, 0);
  png(smokeResult.stdout, 160, 128);
  assert.ok(
    countChromaticPixels(smokeResult.stdout, 35) > 200,
    'inline model render must display embedded GLB albedo textures, not monochrome clay',
  );

  assert.equal(berryResult.status, 0, berryResult.stderr.toString());
  assert.ok(
    countChromaticPixels(berryResult.stdout, 40) > 1000,
    'berry_thicket render must display richly colored GLB textures, not white clay',
  );

  assert.equal(tavernResult.status, 0, tavernResult.stderr.toString());
  assert.ok(
    countChromaticPixels(tavernResult.stdout, 40) > 2000,
    'tavern render must display richly colored LOD0 textures without untextured LOD2 shell ghosting',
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
    await testCliRenders();
    await testCliCancellation();
  },
  knight: () => testKnightArmorCapture(armorTools),
  'knight-flipbook': () => testKnightFlipbookCapture(armorTools),
  horse: () => testBardingArmorCapture(armorTools),
  'horse-flipbook': () => testBardingFlipbookCapture(armorTools),
  'model-sheet-encodes': testModelSheetEncodes,
  'world-road': () => testWorldTextures('road'),
  'world-barn': () => testWorldTextures('barn'),
  'world-tavern': () => testWorldTextures('tavern'),
  'world-atmo-night': testThornholdNightGrade,
  metro: testMetroCrossingCliCaptures,
  'metro-night': testMetroNightCaptures,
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
