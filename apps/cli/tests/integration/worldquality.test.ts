import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { decodePngBytesRgba, waitForMeshoptEncoder } from '@ashfox/engine-core';
import { LOOK_QUALITY_TIERS } from '@ashfox/engine-core/exports/worldSdk';
import { DEFAULT_VIEW } from '@ashfox/render-core/observation/contract';
import { validateSinglePreview } from '../../../../packages/engine-core/src/project/directory/previewDecl';
import { ChromeRenderer } from '../../src/observe/chrome';
import { renderMedia } from '../../src/observe/operations';
import { prepareObservation, sealObservation } from '../../src/observe/prepare';
import { assertWorldWeatherOptions } from '../../src/observe/weather';
import { applyCameraDesign, writeWorldPreview } from './support/cameraPanel';
import { assertWorldPng } from './support/worldframe';

const preview = (name: string, options: string) =>
  `preview ${name} { camera = perspective; at = (32, 18, 44); target = (0, 6, 0); camera { fov = 52; } size = (99, 67); stage = golden_hour; weather = rain; wetness = 0.4; rain = 0.25; ${options} }`;
const transparentPreview = (name: string, ev: number) =>
  preview(name, 'background = transparent;').replace(
    'fov = 52;',
    `fov = 52; ev_compensation = ${ev};`,
  );

const source = `ashfox 1
world tidal_glass {
  terrain { size = 64u; chunk_size = 32u; chunk_quads = 4; seed = 11; edge = ocean; sea_level = 6; hydrology { rivers = 0; lakes = false; } }
  ${preview('lagoon', 'quality = high;')}
  ${preview('reef', 'quality = balanced;')}
  ${preview('sunset', '')}
  ${preview('flags', 'look = overcast_moody; quality = mobile;')}
  ${transparentPreview('clear_normal', 0)}
  ${transparentPreview('clear_dim', -2)}
  region island { landform = island; at = (0, 0); radius = 14; elevation = 10; climate = temperate; }
}`;

async function run(): Promise<void> {
  // 1. Quality / preview option validation boundaries.
  assert.throws(
    () => assertWorldWeatherOptions('world', { ...DEFAULT_VIEW, quality: 'high', camera: 'top' }),
    /does not support quality/,
  );
  const read = (kind: Parameters<typeof validateSinglePreview>[0], quality: unknown) =>
    validateSinglePreview(
      kind,
      { name: 'tide', properties: { quality } },
      new Set(),
      'tide.ashfox',
    );
  for (const tier of Object.keys(LOOK_QUALITY_TIERS))
    assert.equal(read('world', tier).quality, tier);
  for (const bad of ['cinema', 'constructor', '', 1, null])
    assert.throws(() => read('world', bad), /Invalid quality/);
  for (const k of ['sprite', 'sound'] as const)
    assert.throws(() => read(k, 'high'), /quality requires a 3D asset/);

  // 2. Real Chrome WebGL2 quality/look/exposure rendering & CLI flag parity.
  await waitForMeshoptEncoder();
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'ashfox-quality-'));
  const browser = new ChromeRenderer();
  try {
    const file = path.join(temp, 'assets/worlds/tidal_glass.ashfox');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    let edited = source;
    for (const [k, v] of Object.entries({
      preset: 'portrait_subject',
      quality: 'high',
      look: 'golden_hour',
      focus: 'subject',
    })) {
      edited = writeWorldPreview(edited, 'sunset', k, v);
    }
    edited = applyCameraDesign(edited, 'default', 'sunset');
    fs.writeFileSync(file, edited);

    const asset = await prepareObservation(sealObservation({ file }), {
      previewViews: ['lagoon', 'reef', 'sunset', 'clear_normal', 'clear_dim'],
    });
    const signal = new AbortController().signal;
    const hashOf = async (name: string) => {
      const media = await renderMedia(asset, name, browser, signal);
      assertWorldPng(media.bytes, 99, 67, name);
      return createHash('sha256').update(media.bytes).digest('hex');
    };
    const lagoonHash = await hashOf('lagoon');
    const reefHash = await hashOf('reef');
    const sunsetHash = await hashOf('sunset');
    assert.notEqual(reefHash, lagoonHash);
    assert.notEqual(sunsetHash, lagoonHash);

    const foreground = async (name: string) => {
      const img = decodePngBytesRgba((await renderMedia(asset, name, browser, signal)).bytes)!;
      const alpha = img.rgba.filter((_, i) => i % 4 === 3);
      assert.ok(alpha.includes(0) && alpha.includes(255));
      let rgb = 0;
      for (let i = 0; i < img.rgba.length; i += 4)
        if (img.rgba[i + 3] === 255) rgb += img.rgba[i]! + img.rgba[i + 1]! + img.rgba[i + 2]!;
      return { alpha, rgb };
    };
    const normal = await foreground('clear_normal');
    const dim = await foreground('clear_dim');
    assert.deepEqual(dim.alpha, normal.alpha);
    assert.ok(dim.rgb < normal.rgb);
    await browser.close();

    const flagged = execFileSync(
      process.execPath,
      [
        path.resolve(__dirname, '../../dist/ashfox.cjs'),
        'render',
        file,
        '--view',
        'flags',
        '--camera',
        'portrait_subject',
        '--camera-set',
        'focus=subject',
        '--look',
        'golden_hour',
        '--quality',
        'high',
      ],
      { timeout: 55000 },
    );
    assert.equal(flagged.subarray(1, 4).toString(), 'PNG');
    assert.equal(createHash('sha256').update(flagged).digest('hex'), sunsetHash);

    // 3. Actual CLI WebGL2 render honors workspace world/water settings.
    const cfgDir = path.join(temp, 'cfg-world');
    const cfgWorldFile = path.join(cfgDir, 'assets/worlds/bay.ashfox');
    fs.mkdirSync(path.dirname(cfgWorldFile), { recursive: true });
    const cfgWorldSource = `ashfox 1
world bay {
  terrain { size = 64u; chunk_size = 64u; seed = 7; edge = ocean; hydrology { rivers = 1; lakes = true; } }
  preview default { camera = perspective; at = (28, 18, 36); target = (0, 6, 0); size = (96, 64); }
  region peak { landform = ridged_spire; at = (0, 0); radius = 24; elevation = 48; climate = tundra; blend = 6; }
  region basin { landform = continent; at = (0, 0); radius = 44; elevation = 4; climate = temperate; blend = 0; }
}`;
    fs.writeFileSync(cfgWorldFile, cfgWorldSource);
    const configured = {
      world: { floraDensity: 0, aoStrength: 0 },
      water: { flowSpeed: 2.5 },
    };
    fs.writeFileSync(
      path.join(cfgDir, '.ashfoxworkspace'),
      JSON.stringify({
        format: 'ashfox-workspace',
        version: 1,
        name: 'cfg_world_render',
        packages: [
          {
            name: 'worlds',
            root: 'assets/worlds',
            manifest: {
              format: 'ashfox-package',
              version: 1,
              entries: [{ name: 'bay', path: 'bay.ashfox' }],
              modules: [],
              dependencies: [],
            },
          },
        ],
        include: ['assets/**/*.ashfox'],
        ignore: [],
        build: { directory: 'build/compiler' },
        exports: [],
        settings: configured,
      }),
    );
    const cliRendered = execFileSync(
      process.execPath,
      [
        path.resolve(__dirname, '../../dist/ashfox.cjs'),
        'render',
        cfgWorldFile,
        '--view',
        'default',
      ],
      { timeout: 55000 },
    );
    assertWorldPng(cliRendered, 96, 64, 'cli configured world render');
    const expectedAsset = await prepareObservation(
      sealObservation({ source: cfgWorldSource, name: 'bay.ashfox' }),
      { previewViews: ['default'], settings: configured },
    );
    const defaultAsset = await prepareObservation(
      sealObservation({ source: cfgWorldSource, name: 'bay.ashfox' }),
      { previewViews: ['default'] },
    );
    const expectedPng = (await renderMedia(expectedAsset, 'default', browser, signal)).bytes;
    const defaultPng = (await renderMedia(defaultAsset, 'default', browser, signal)).bytes;
    assertWorldPng(expectedPng, 96, 64, 'expected configured world render');
    assert.notEqual(
      createHash('sha256').update(expectedPng).digest('hex'),
      createHash('sha256').update(defaultPng).digest('hex'),
      'configured world render must differ from default',
    );
    assert.equal(
      createHash('sha256').update(cliRendered).digest('hex'),
      createHash('sha256').update(expectedPng).digest('hex'),
      'CLI WebGL2 render must match configured build',
    );
  } finally {
    await browser.close();
    fs.rmSync(temp, { recursive: true, force: true });
  }
}

run().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
