import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { checkSnapshot } from '@ashfox/asset-build';
import {
  buildStructureGlbBytes,
  decodePngBytesRgba,
  waitForMeshoptEncoder,
  type AshfoxSettingsOverride,
} from '@ashfox/engine-core';
import { LOOK_QUALITY_TIERS } from '@ashfox/engine-core/exports/worldSdk';
import { DEFAULT_VIEW } from '@ashfox/render-core/observation/contract';
import { validateSinglePreview } from '../../../../packages/engine-core/src/project/directory/previewDecl';
import { testDressingIds } from '../../../../packages/engine-core/tests/support/fixtures';
import { parseGlb } from '../../../../packages/engine-core/tests/support/glb';
import { testModelWorkspace } from '../../../../packages/engine-core/tests/support/propbundle';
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

    // 4. Perspective world observation carries caller block overrides into settlement GLBs.
    const settledDir = path.join(temp, 'settled-world');
    const hallSource = `ashfox 1
structure tavern {
  import "std/structure/arch/medieval" as arch;
  size = (9b, 6b, 7b);
  palette { stone = stone_bricks; }
  box { from = (0b, 0b, 0b); to = (8b, 0b, 6b); block = stone; }
  place arch.StoneArchway { at = (1b, 1b, 1b); }
}
`;
    const lifeModels = testModelWorkspace([...testDressingIds, 'chicken', 'flock_bird'], true);
    const lifeImports = lifeModels.entries.map(
      ({ name, path: entryPath }) =>
        `  import "${path.posix.relative('assets/worlds', entryPath)}" as ${name};`,
    );
    const settledWorldSource = `ashfox 1
world settled_bay {
  import "../structures/tavern.ashfox" as tavern;
  import "std/asset/tree/blossom_maple" as blossom_maple;
${lifeImports.join('\n')}
  terrain { size = 64u; chunk_size = 64u; seed = 7; edge = ocean; hydrology { rivers = 0; lakes = false; } }
  preview default { camera = perspective; at = (20, 22, 26); target = (0, 10, 0); size = (96, 64); }
  preview away { camera = perspective; at = (-60, 22, -60); target = (-120, 10, -120); size = (96, 64); }
  preview top { camera = top; size = (96, 64); }
  region island { landform = island; at = (0, 0); radius = 24; elevation = 10; climate = temperate; }
  settlement town {
    at = (0, 0);
    radius = 10;
    safe_zone = 12;
    flatten { falloff_radius = 4; }
    plan = main_street;
    center = none;
    dressing = low;
    infill = false;
    buildings {
      use north_inn : tavern { offset = (0.5, 0, 0.5); facing = south; }
    }
  }
}
`;
    const hallFile = path.join(settledDir, 'assets/structures/tavern.ashfox');
    const settledWorldFile = path.join(settledDir, 'assets/worlds/settled_bay.ashfox');
    fs.mkdirSync(path.dirname(hallFile), { recursive: true });
    fs.mkdirSync(path.dirname(settledWorldFile), { recursive: true });
    fs.writeFileSync(hallFile, hallSource);
    fs.writeFileSync(settledWorldFile, settledWorldSource);
    for (const file of lifeModels.files) {
      const dest = path.join(settledDir, file.path);
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.writeFileSync(dest, file.source);
    }
    const workspaceSettings: AshfoxSettingsOverride = {
      blocks: { tilePx: 128, normalStrength: 0.35 },
    };
    const callerSettings: {
      blocks: { tilePx: 32 | 64; normalStrength: number };
    } = {
      blocks: { tilePx: 32, normalStrength: 2.0 },
    };
    fs.writeFileSync(
      path.join(settledDir, '.ashfoxworkspace'),
      JSON.stringify({
        format: 'ashfox-workspace',
        version: 1,
        name: 'settled_world_render',
        packages: [
          ...lifeModels.packages,
          {
            name: 'structures',
            root: 'assets/structures',
            manifest: {
              format: 'ashfox-package',
              version: 1,
              entries: [{ name: 'tavern', path: 'tavern.ashfox' }],
              modules: [],
              dependencies: [],
            },
          },
          {
            name: 'worlds',
            root: 'assets/worlds',
            manifest: {
              format: 'ashfox-package',
              version: 1,
              entries: [{ name: 'settled_bay', path: 'settled_bay.ashfox' }],
              modules: [],
              dependencies: [{ name: 'structures' }, { name: 'models' }],
            },
          },
        ],
        include: ['assets/**/*.ashfox'],
        ignore: [],
        build: { directory: 'build/compiler' },
        exports: [],
        settings: workspaceSettings,
      }),
    );

    const readAtlasTextures = (glb: Uint8Array) => {
      const { doc, binBytes } = parseGlb(glb);
      const readPng = (texIdx: number | undefined) => {
        assert.ok(texIdx !== undefined, 'missing GLB texture index');
        const sourceIdx = doc.textures?.[texIdx]?.source;
        assert.ok(sourceIdx !== undefined, 'missing GLB image source');
        const bvIdx = doc.images?.[sourceIdx]?.bufferView;
        assert.ok(bvIdx !== undefined, 'missing GLB image bufferView');
        const bv = doc.bufferViews[bvIdx]!;
        const img = decodePngBytesRgba(
          binBytes.subarray(bv.byteOffset ?? 0, (bv.byteOffset ?? 0) + bv.byteLength),
        );
        assert.ok(img, 'failed to decode GLB PNG');
        return img;
      };
      const mat = doc.materials?.find(
        (m) => m.pbrMetallicRoughness?.baseColorTexture?.index !== undefined && m.normalTexture,
      );
      assert.ok(mat, 'expected textured GLB material with normal map');
      return {
        base: readPng(mat.pbrMetallicRoughness?.baseColorTexture?.index),
        normal: readPng(mat.normalTexture?.index),
      };
    };
    const directAtlas = (settings: AshfoxSettingsOverride) => {
      const built = checkSnapshot(
        sealObservation({ source: hallSource, name: 'tavern.ashfox' }),
        settings,
      );
      const product = built.products[0];
      assert.equal(product?.kind, 'structure');
      return readAtlasTextures(buildStructureGlbBytes(product.structure, { includeLods: false }));
    };
    const expectedCallerAtlas = directAtlas({
      blocks: { tilePx: 32, normalStrength: 2.0 },
    });
    const expectedWorkspaceAtlas = directAtlas(workspaceSettings);
    assert.ok(expectedCallerAtlas.base.width < expectedWorkspaceAtlas.base.width);
    assert.notDeepEqual(expectedCallerAtlas.normal.rgba, expectedWorkspaceAtlas.normal.rgba);

    let lastServed:
      | {
          readonly structures: Readonly<Record<string, string>>;
          readonly fetched: Map<string, Uint8Array>;
        }
      | undefined;
    const baseWorldAssets = browser.worldAssets.bind(browser);
    browser.worldAssets = async (bundle, structures, start) => {
      const server = await baseWorldAssets(bundle, structures, start);
      const fetched = new Map<string, Uint8Array>();
      for (const [id, url] of Object.entries(server.structures)) {
        const res = await fetch(url);
        assert.equal(res.status, 200, `GET ${id} structure GLB`);
        fetched.set(id, new Uint8Array(await res.arrayBuffer()));
      }
      lastServed = { structures: server.structures, fetched };
      return server;
    };
    try {
      const snapshot = sealObservation({ file: settledWorldFile });
      const snapshotSettingsBefore = structuredClone(snapshot.config.settings);
      const overrideAsset = await prepareObservation(snapshot, {
        previewViews: ['default', 'away', 'top'],
        settings: callerSettings,
      });
      // Mutate the caller object after preparation to confirm prepared settings are detached.
      callerSettings.blocks.tilePx = 64;
      assert.deepEqual(snapshot.config.settings, snapshotSettingsBefore);
      assert.equal(overrideAsset.worldView?.bundles.has('top'), false);

      const overrideFrame = (await renderMedia(overrideAsset, 'default', browser, signal)).bytes;
      assertWorldPng(overrideFrame, 96, 64, 'caller override settlement perspective');
      const servedOverrideGlb = lastServed?.fetched.get('tavern');
      assert.ok(servedOverrideGlb, 'visible settlement structure GLB must be served');
      const servedOverrideAtlas = readAtlasTextures(servedOverrideGlb);
      assert.equal(servedOverrideAtlas.base.width, expectedCallerAtlas.base.width);
      assert.equal(servedOverrideAtlas.base.height, expectedCallerAtlas.base.height);
      assert.equal(servedOverrideAtlas.normal.width, expectedCallerAtlas.normal.width);
      assert.equal(servedOverrideAtlas.normal.height, expectedCallerAtlas.normal.height);
      assert.deepEqual(servedOverrideAtlas.normal.rgba, expectedCallerAtlas.normal.rgba);

      const awayFrame = (await renderMedia(overrideAsset, 'away', browser, signal)).bytes;
      assertWorldPng(awayFrame, 96, 64, 'away view without settlement');
      assert.equal('tavern' in (lastServed?.structures ?? {}), false);

      const overrideTop = (await renderMedia(overrideAsset, 'top', browser, signal)).bytes;
      assertWorldPng(overrideTop, 96, 64, 'caller override top view');

      const workspaceAsset = await prepareObservation(snapshot, {
        previewViews: ['default', 'top'],
      });
      assert.deepEqual(snapshot.config.settings, snapshotSettingsBefore);
      const workspaceFrame = (await renderMedia(workspaceAsset, 'default', browser, signal)).bytes;
      assertWorldPng(workspaceFrame, 96, 64, 'workspace-only settlement perspective');
      const servedWorkspaceGlb = lastServed?.fetched.get('tavern');
      assert.ok(servedWorkspaceGlb, 'workspace-only settlement structure GLB must be served');
      const servedWorkspaceAtlas = readAtlasTextures(servedWorkspaceGlb);
      assert.equal(servedWorkspaceAtlas.base.width, expectedWorkspaceAtlas.base.width);
      assert.equal(servedWorkspaceAtlas.base.height, expectedWorkspaceAtlas.base.height);
      assert.equal(servedWorkspaceAtlas.normal.width, expectedWorkspaceAtlas.normal.width);
      assert.equal(servedWorkspaceAtlas.normal.height, expectedWorkspaceAtlas.normal.height);
      assert.deepEqual(servedWorkspaceAtlas.normal.rgba, expectedWorkspaceAtlas.normal.rgba);

      const workspaceTop = (await renderMedia(workspaceAsset, 'top', browser, signal)).bytes;
      assertWorldPng(workspaceTop, 96, 64, 'workspace-only top view');
      assert.deepEqual(overrideTop, workspaceTop, 'top-view control must remain unchanged');
    } finally {
      browser.worldAssets = baseWorldAssets;
    }
  } finally {
    await browser.close();
    fs.rmSync(temp, { recursive: true, force: true });
  }
}

run().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
