'use strict';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawn } from 'node:child_process';
import { decodePngBytesRgba, waitForMeshoptEncoder } from '@ashfox/engine-core';
import { build, type BuildOptions } from 'esbuild';
import { ChromeRenderer } from '../../src/observe/chrome';
import { renderWorldTopMedia } from '../../src/observe/operations';
import { prepare, sealObservation } from '../../src/observe/prepare';
import { startWorldAssetServer } from '../../src/observe/worldServer';
import { testFlagshipArmorCapture } from './support/armorcapture';

const { SDK_TEXT_LOADERS } = require('../../../../scripts/shared/sdkLibrary') as {
  readonly SDK_TEXT_LOADERS: BuildOptions['loader'];
};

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

const verifyTexturePatches = (frame: unknown, patches: readonly TexturePatch[]): void => {
  assert.ok(
    frame && typeof frame === 'object' && 'data' in frame && typeof frame.data === 'string',
  );
  const image = decodePngBytesRgba(Buffer.from(frame.data, 'base64'));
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

const testWorldTextures = async (): Promise<void> => {
  const source = path.join(root, 'showcase/assets/worlds/thornhold_basin.ashfox');
  const prepared = prepare(sealObservation({ file: source }));
  assert.equal(prepared.product?.kind, 'world');
  await waitForMeshoptEncoder();
  const server = await startWorldAssetServer(
    prepared.product.world,
    prepared.product.sourcePath,
    prepared.files,
  );
  const browser = new ChromeRenderer();
  const globals = globalThis as typeof globalThis & {
    ASHFOX_OBSERVER_BUNDLE?: string;
  };
  const previousBundle = globals.ASHFOX_OBSERVER_BUNDLE;
  try {
    globals.ASHFOX_OBSERVER_BUNDLE = (
      await build({
        entryPoints: [path.join(root, 'packages/render-core/src/worldRender.ts')],
        bundle: true,
        platform: 'browser',
        format: 'iife',
        globalName: 'WorldTextureTest',
        loader: SDK_TEXT_LOADERS,
        write: false,
        plugins: [
          {
            name: 'world-atlas-audit',
            setup(bundle) {
              bundle.onLoad({ filter: /[/\\]worldRender\.ts$/ }, ({ path: file }) => {
                const audit = path.join(__dirname, 'support/worldatlasaudit.ts');
                const lifeShadow = path.join(__dirname, 'support/worldlifeshadow.ts');
                const source = fs.readFileSync(file, 'utf8');
                const insertion = 'atmo.update(camera, 0);';
                assert.ok(source.includes(insertion));
                return {
                  loader: 'ts',
                  contents:
                    `import { auditWorldAtlas } from ${JSON.stringify(audit)};\n` +
                    `export { auditLifeShadow } from ${JSON.stringify(lifeShadow)};\n` +
                    source.replace(insertion, `${insertion} auditWorldAtlas(worldRoot);`),
                };
              });
            },
          },
        ],
      })
    ).outputFiles![0]!.text;
    await browser.start();
    await browser.evaluate('WorldTextureTest.auditLifeShadow()');
    const views = [
      {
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
      {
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
      {
        camPos: [18.2, 42.65, -24.3],
        lookAt: [23.9, 41.65, -35],
        stage: 'golden_hour',
        fovDeg: 72,
        patches: [
          ['tavern pillar', 500, 270, 50, 65, 0.2],
          ['stair tread', 920, 479, 65, 33, 0.75],
        ],
      },
    ] satisfies readonly {
      camPos: number[];
      lookAt: number[];
      stage: string;
      fovDeg: number;
      patches: readonly TexturePatch[];
    }[];
    for (const { patches, ...view } of views) {
      const payload = {
        ...view,
        manifestUrl: server.manifestUrl,
        structures: server.structures,
      };
      const frame = await browser.evaluate(
        `WorldTextureTest.renderWorldObservation(${JSON.stringify(payload)}, 1152, 720)`,
      );
      verifyTexturePatches(frame, patches);
    }
  } finally {
    if (previousBundle === undefined) delete globals.ASHFOX_OBSERVER_BUNDLE;
    else globals.ASHFOX_OBSERVER_BUNDLE = previousBundle;
    await browser.close();
    await server.close();
  }
};

const measureFrame = (bytes: Buffer): { readonly meanLum: number; readonly neonPx: number } => {
  const image = decodePngBytesRgba(bytes);
  assert.ok(image, 'rendered PNG must decode to RGBA');
  const { rgba, width, height } = image;
  let lumSum = 0;
  let neonPx = 0;
  for (let i = 0; i < rgba.length; i += 4) {
    const [r, g, b] = [rgba[i]!, rgba[i + 1]!, rgba[i + 2]!];
    lumSum += 0.2126 * r + 0.7152 * g + 0.0722 * b;
    const mx = Math.max(r, g, b);
    const mn = Math.min(r, g, b);
    if (mx >= 140 && mx - mn >= 65) neonPx += 1;
  }
  return { meanLum: lumSum / (width * height), neonPx };
};

const testMetroCrossingCaptures = async (): Promise<void> => {
  const source = path.join(root, 'showcase/assets/worlds/metro_crossing.ashfox');
  const prepared = prepare(sealObservation({ file: source }));
  assert.equal(prepared.product?.kind, 'world');
  const { world } = prepared.product;
  const settlement = world.settlements.find((s) => s.name === 'central_crossing');
  assert.equal(settlement?.regime, 'modern_urban');
  assert.ok(
    world.worldState?.life?.residents.some((r) => r.trade === 'commuter'),
    'metro_crossing must compile modern_urban commuters',
  );
  assert.ok(
    (world.worldState?.life?.vehicles?.length ?? 0) > 0,
    'metro_crossing must compile animated arterial lane vehicles',
  );
  assert.ok(
    settlement?.village?.props.some((p) => p.kind === 'parked_vehicle'),
    'metro_crossing must place curbside parked vehicles',
  );
  const byName = new Map(prepared.declarations.previews.map((p) => [p.name, p]));
  const overviewSpec = byName.get('overview');
  assert.ok(overviewSpec, 'overview preview must be declared');
  const overviewPng = Buffer.from(
    renderWorldTopMedia(world, {
      width: overviewSpec.width ?? 512,
      height: overviewSpec.height ?? 512,
      camera: 'top',
      zoom: 1,
      environment: 'studio',
      background: 'environment',
      time: 0,
      fps: 10,
      wireframe: false,
      skeleton: false,
      textures: true,
      scale: 1,
      stage: 'final',
      mode: 'motion',
    }),
  );
  png(overviewPng, overviewSpec.width ?? 512, overviewSpec.height ?? 512);
  await waitForMeshoptEncoder();
  const server = await startWorldAssetServer(world, prepared.product.sourcePath, prepared.files);
  const browser = new ChromeRenderer();
  const globals = globalThis as typeof globalThis & {
    ASHFOX_OBSERVER_BUNDLE?: string;
  };
  const previousBundle = globals.ASHFOX_OBSERVER_BUNDLE;
  try {
    globals.ASHFOX_OBSERVER_BUNDLE = (
      await build({
        entryPoints: [path.join(root, 'packages/render-core/src/worldRender.ts')],
        bundle: true,
        platform: 'browser',
        format: 'iife',
        globalName: 'MetroCaptureTest',
        loader: SDK_TEXT_LOADERS,
        write: false,
      })
    ).outputFiles![0]!.text;
    await browser.start();
    const metrics = new Map<string, { readonly meanLum: number; readonly neonPx: number }>();
    for (const viewName of ['day_avenue', 'back_alley', 'night_neon'] as const) {
      const spec = byName.get(viewName);
      assert.ok(
        spec?.position && spec.target && spec.stage,
        `${viewName} preview must declare stage and camera`,
      );
      const payload = {
        manifestUrl: server.manifestUrl,
        structures: server.structures,
        camPos: spec.position,
        lookAt: spec.target,
        fovDeg: spec.fov ?? 64,
        stage: spec.stage,
      };
      const frame = (await browser.evaluate(
        `MetroCaptureTest.renderWorldObservation(${JSON.stringify(payload)}, ${spec.width ?? 960}, ${spec.height ?? 600})`,
      )) as { readonly data: string };
      const bytes = Buffer.from(frame.data, 'base64');
      png(bytes, spec.width ?? 960, spec.height ?? 600);
      metrics.set(viewName, measureFrame(bytes));
    }
    const day = metrics.get('day_avenue')!;
    const night = metrics.get('night_neon')!;
    assert.ok(
      night.meanLum < day.meanLum * 0.72,
      `night_neon luminance (${night.meanLum.toFixed(1)}) must be darker than day_avenue (${day.meanLum.toFixed(1)})`,
    );
    assert.ok(
      night.neonPx > 120,
      `night_neon must contain saturated emissive neon/headlight pixels (got ${night.neonPx})`,
    );
  } finally {
    if (previousBundle === undefined) delete globals.ASHFOX_OBSERVER_BUNDLE;
    else globals.ASHFOX_OBSERVER_BUNDLE = previousBundle;
    await browser.close();
    await server.close();
  }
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

async function main() {
  // Single minimal CDP pipe smoke + pure-Node CLI validation checks in parallel.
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
  await testWorldTextures();
  await testFlagshipArmorCapture(runAsync, png, countChromaticPixels);
  await testMetroCrossingCaptures();
  console.log(
    'CDP smoke, world texture detail, flagship armor capture, metro_crossing captures, CLI validation flags, and cancellation passed',
  );
}

main()
  .finally(() => fs.rmSync(temp, { recursive: true, force: true }))
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
