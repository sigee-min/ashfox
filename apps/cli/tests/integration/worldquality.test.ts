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
import { assertWorldPng } from './support/worldframe';

const preview = (name: string, options: string, lens = '') =>
  `preview ${name} { camera = perspective; at = (40m, 30m, 50m); target = (0m, 8m, 0m); camera { fov = 52; ${lens} } size = (99, 67); stage = golden_hour; weather = rain; wetness = 0.4; rain = 0.25; ${options} }`;
const transparent = (name: string, ev: number) =>
  preview(name, 'background = transparent;', `ev_compensation = ${ev};`);
const lens = 'preset = portrait_subject; focus = subject;';

const source = `ashfox 1
world tidal_glass { import "std/world/terrain/landscapes" as lands; seed = 7; block = 1m;
  eye_above = 32m; travel = (128m, 128m); projection_scale = 69;
  terrain ground { preset = lands.green_coast; size = (128m, 128m); }
  ${preview('lagoon', 'quality = high;')}
  ${preview('reef', 'quality = balanced;')}
  ${preview('sunset', 'quality = high; look = golden_hour;', lens)}
  ${preview('flags', 'look = overcast_moody; quality = mobile;')}
  ${transparent('clear_normal', 0)}
  ${transparent('clear_dim', -2)}
}`;

async function run(): Promise<void> {
  // 1. Quality / preview option validation boundaries.
  assert.throws(
    () =>
      assertWorldWeatherOptions('world', {
        ...DEFAULT_VIEW,
        quality: 'high',
        camera: 'top',
      }),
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
    const file = path.join(temp, 'tidal_glass.ashfox');
    fs.writeFileSync(file, source);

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
    // The same still from a session of its own is the same to the byte.
    const again = async (prepared: typeof asset) => {
      const fresh = new ChromeRenderer();
      try {
        return (await renderMedia(prepared, 'lagoon', fresh, signal)).bytes;
      } finally {
        await fresh.close();
      }
    };
    assert.equal(
      createHash('sha256')
        .update(await again(asset))
        .digest('hex'),
      lagoonHash,
    );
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
    const opaque = decodePngBytesRgba((await renderMedia(asset, 'lagoon', browser, signal)).bytes)!;
    assert.ok(opaque.rgba.every((value, i) => i % 4 !== 3 || value === 255));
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

    // 3. The CLI render honours the workspace settings of a world.
    const cfgFile = path.join(temp, 'cfg/assets/worlds/tidal_glass.ashfox');
    fs.mkdirSync(path.dirname(cfgFile), { recursive: true });
    fs.writeFileSync(cfgFile, source);
    const settings = { world: { floraDensity: 0 } };
    fs.writeFileSync(
      path.join(temp, 'cfg/.ashfoxworkspace'),
      JSON.stringify({
        libraries: [{ name: 'std' }],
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
              entries: [{ name: 'tidal_glass', path: 'tidal_glass.ashfox' }],
              modules: [],
              dependencies: [],
            },
          },
        ],
        include: ['assets/**/*.ashfox'],
        ignore: [],
        build: { directory: 'build/compiler' },
        exports: [],
        settings,
      }),
    );
    const configured = execFileSync(
      process.execPath,
      [path.resolve(__dirname, '../../dist/ashfox.cjs'), 'render', cfgFile, '--view', 'lagoon'],
      { timeout: 55000 },
    );
    assertWorldPng(configured, 99, 67, 'cli configured world render');
    assert.notEqual(createHash('sha256').update(configured).digest('hex'), lagoonHash);
    const expected = await prepareObservation(
      sealObservation({ source, name: 'tidal_glass.ashfox' }),
      {
        previewViews: ['lagoon'],
        settings,
      },
    );
    assert.ok(configured.equals(await again(expected)));
  } finally {
    await browser.close();
    fs.rmSync(temp, { recursive: true, force: true });
  }
}

run().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
