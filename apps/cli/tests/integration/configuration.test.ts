'use strict';
import { CLI_BIN, commandOutput } from './support/observecheck';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawnSync } from 'node:child_process';
import * as THREE from 'three';
import { readWorldManifest } from '../../../../packages/library/sdk/spec/worldManifest';
import { mountAshfoxWorldWater } from '../../../../packages/library/sdk/three/adapters/v185';
import { parseGlbJson } from '../../../../packages/engine-core/tests/support/glb';
import { prepareObservation, sealObservation } from '../../src/observe/prepare';
const cli = CLI_BIN;
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'ashfox-config-'));
const folder = "Mira's Game – Jo’s Edition";
const root = path.join(temp, folder);
const run = async (...args: string[]) => {
  const result = await commandOutput([...args, '--json'], { timeout: 60000, executable: cli });
  return { status: result.status, report: JSON.parse(String(result.stdout)) };
};
void (async () => {
  try {
    const created = await commandOutput(['init', folder], { cwd: temp });
    assert.equal(created.status, 0, created.stderr);
    // Supply the same project-local CLI that the installed starter adapter looks up.
    const scope = path.join(root, 'node_modules/@ashfox');
    fs.mkdirSync(scope, { recursive: true });
    fs.symlinkSync(path.resolve(__dirname, '../..'), path.join(scope, 'cli'), 'junction');
    const runHint = (label: string) => {
      const line = created.stdout.split('\n').find((entry) => entry.startsWith(label));
      assert.ok(line, created.stdout);
      const command = line.slice(label.length);
      const windows = process.platform === 'win32';
      const args = windows
        ? [
            '-NoProfile',
            '-Command',
            '[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false); ' +
              `function ashfox { node $env:ASHFOX_TEST_CLI @args }; ${command}; exit $LASTEXITCODE`,
          ]
        : ['-c', `ashfox() { node "$ASHFOX_TEST_CLI" "$@"; }; ${command}`];
      const result = spawnSync(windows ? 'powershell.exe' : '/bin/sh', args, {
        cwd: temp,
        encoding: 'utf8',
        timeout: 60000,
        env: { ...process.env, ASHFOX_TEST_CLI: cli },
      });
      assert.equal(result.status, 0, result.error?.message ?? result.stderr + result.stdout);
      return JSON.parse(result.stdout);
    };
    const file = path.join(root, '.ashfoxworkspace.mjs');
    const initial = fs.readFileSync(file, 'utf8');
    const first = runHint('Build: ');
    assert.equal(first.result.exports.length, 5);
    assert.ok(
      first.result.exports.every((item: { directory: string }) =>
        item.directory.startsWith(path.join(fs.realpathSync(root), 'build')),
      ),
    );
    const second = await run('build', file);
    assert.equal(second.report.result.bundleHash, first.result.bundleHash);
    assert.equal(
      (await run('check', path.join(root, 'assets/sprites/wayfinder_dial.ashfox'))).status,
      0,
    );
    const adapted = runHint('Integration: ');
    assert.equal(adapted.bundleHash, first.result.bundleHash);
    const consumer = spawnSync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `
    import { pathToFileURL } from 'node:url';
    import fs from 'node:fs';
    const { buildAssets } = await import(pathToFileURL(process.argv[1]).href);
    const built = buildAssets(process.argv[2]);
    const item = built.catalog.assets.find(asset => asset.id === 'items_wayfinder_dial');
    const file = item.files.find(file => file.path.endsWith('.png'));
    const target = built.file(item.id, file.path.slice(('assets/' + item.id + '/').length));
    if (!fs.existsSync(target)) throw new Error('Missing file');
    let rejected = false;
    try { built.file('missing', '../other.png'); } catch { rejected = true; }
    if (!rejected) throw new Error('Unknown file accepted');
  `,
        path.join(root, 'assets.mjs'),
        cli,
      ],
      { encoding: 'utf8', timeout: 60000 },
    );
    assert.equal(consumer.status, 0, consumer.stderr);
    fs.writeFileSync(file, initial.replace('build/assets/compiler', 'build/custom/compiler'));
    const customized = spawnSync(process.execPath, [path.join(root, 'assets.mjs'), cli], {
      encoding: 'utf8',
      timeout: 60000,
    });
    assert.equal(customized.status, 0, customized.stderr);
    assert.ok(
      JSON.parse(String(customized.stdout)).bundlePath.includes(
        path.join('build', 'custom', 'compiler'),
      ),
    );
    fs.writeFileSync(file, initial);
    const pointer = path.join(root, 'build/assets/compiler/current.json');
    const before = fs.readFileSync(pointer, 'utf8');
    fs.writeFileSync(
      file,
      initial.replace("name: 'game-assets'", "name: 'game-assets', unknown: true"),
    );
    assert.notEqual((await run('build', file)).status, 0);
    assert.equal(fs.readFileSync(pointer, 'utf8'), before);
    fs.writeFileSync(
      file,
      "import fs from 'node:fs'; const count = Number(fs.existsSync('count') ? fs.readFileSync('count', 'utf8') : 0) + 1; fs.writeFileSync('count', String(count));\n" +
        initial.replace("name: 'game-assets'", "name: 'game-' + count"),
    );
    assert.equal((await run('build', file)).report.diagnostics[0].code, 'source.changed');
    assert.equal(fs.readFileSync(pointer, 'utf8'), before);
    fs.unlinkSync(path.join(root, 'count'));
    fs.writeFileSync(file, 'throw new Error("configuration failure");');
    assert.equal((await run('build', file)).report.diagnostics[0].code, 'workspace.evaluate');
    fs.writeFileSync(file, initial);
    fs.writeFileSync(path.join(root, '.ashfoxworkspace'), '{}');
    assert.equal((await run('build', file)).report.diagnostics[0].code, 'workspace.ambiguous');
    fs.unlinkSync(path.join(root, '.ashfoxworkspace'));
    const outside = path.join(temp, 'external.mjs');
    fs.writeFileSync(
      outside,
      "import fs from 'node:fs'; fs.writeFileSync('EXECUTED', 'bad');\n" + initial,
    );
    fs.unlinkSync(file);
    fs.symlinkSync(outside, file);
    assert.equal(
      (await run('check', path.join(root, 'assets/sprites/wayfinder_dial.ashfox'))).report
        .diagnostics[0].code,
      'path.symlink',
    );
    assert.equal(fs.existsSync(path.join(root, 'EXECUTED')), false);
    fs.unlinkSync(file);
    fs.writeFileSync(file, initial);
    fs.rmSync(path.join(root, 'build'), { recursive: true });
    assert.equal((await run('build', file)).report.result.bundleHash, first.result.bundleHash);
    const jsonRoot = path.join(temp, 'json-settings-check');
    fs.mkdirSync(path.join(jsonRoot, 'assets/sprites'), { recursive: true });
    fs.copyFileSync(
      path.join(root, 'assets/sprites/wayfinder_dial.ashfox'),
      path.join(jsonRoot, 'assets/sprites/wayfinder_dial.ashfox'),
    );
    const jsonWorkspace = path.join(jsonRoot, '.ashfoxworkspace');
    const baseJsonConfig = {
      format: 'ashfox-workspace',
      version: 1,
      name: 'json_settings_check',
      packages: [
        {
          name: 'sprites',
          root: 'assets/sprites',
          manifest: {
            format: 'ashfox-package',
            version: 1,
            entries: [{ name: 'wayfinder_dial', path: 'wayfinder_dial.ashfox' }],
            modules: [],
            dependencies: [],
          },
        },
      ],
      include: ['assets/**/*.ashfox'],
      ignore: [],
      build: { directory: 'build/compiler' },
      exports: [],
    };
    fs.writeFileSync(
      jsonWorkspace,
      JSON.stringify({
        ...baseJsonConfig,
        settings: { blocks: { tilePx: 32, noiseStrength: 0 }, water: { flowSpeed: 0 } },
      }),
    );
    assert.equal((await run('check', jsonWorkspace)).status, 0);
    for (const [patch, pointer] of [
      [{ settings: { blocks: { tilePx: { toString: 0 } } } }, '/settings/blocks/tilePx'],
      [{ name: { toString: 0 } }, '/name'],
    ] as const) {
      fs.writeFileSync(jsonWorkspace, JSON.stringify({ ...baseJsonConfig, ...patch }));
      const checked = await run('check', jsonWorkspace);
      assert.notEqual(checked.status, 0);
      assert.equal(checked.report.diagnostics[0].code, 'workspace.config');
      assert.ok(checked.report.diagnostics[0].message.includes(pointer));
      assert.ok(!checked.report.diagnostics[0].message.includes('TypeError'));
      assert.ok(!checked.report.diagnostics[0].message.includes('primitive'));
    }
    // World water settings CLI integration: defaults, env, --set, precedence, zeroes, validation, runtime mount.
    const waterRoot = path.join(temp, 'water-settings-cli');
    fs.mkdirSync(path.join(waterRoot, 'assets/worlds'), { recursive: true });
    const waterSourcePath = path.join(waterRoot, 'assets/worlds/bay.ashfox');
    const waterSource = (extra = '') => `ashfox 1
world bay {
  terrain { size = 64u; chunk_size = 64u; seed = 7; edge = ocean; hydrology { rivers = 1; lakes = true; } }
  region peak { landform = ridged_spire; at = (0, 0); radius = 24; elevation = 48; climate = tundra; blend = 6; }
  region basin { landform = continent; at = (0, 0); radius = 44; elevation = 4; climate = temperate; blend = 0; }
${extra}}`;
    fs.writeFileSync(waterSourcePath, waterSource());
    const waterCfgPath = path.join(waterRoot, '.ashfoxworkspace');
    const writeWaterCfg = (settings?: Record<string, unknown>) =>
      fs.writeFileSync(
        waterCfgPath,
        JSON.stringify({
          format: 'ashfox-workspace',
          version: 1,
          name: 'water_settings_cli',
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
          exports: [
            {
              name: 'bay',
              entry: { packageName: 'worlds', entryName: 'bay' },
              format: 'glb',
              directory: 'dist/bay',
            },
          ],
          ...(settings ? { settings } : {}),
        }),
      );
    const buildWater = async (extraArgs: string[], extraEnv: Record<string, string> = {}) => {
      const res = await commandOutput(
        ['build', waterCfgPath, '--json', '--no-cache', ...extraArgs],
        { timeout: 120000, executable: cli, env: { ...process.env, ...extraEnv } },
      );
      return { status: res.status, report: JSON.parse(String(res.stdout)) };
    };
    const readWaterOut = (report: { result: { bundlePath: string } }) => {
      const outDir = path.join(report.result.bundlePath, 'assets/bay');
      const manifestRaw = fs.readFileSync(path.join(outDir, 'bay.world.json'), 'utf8');
      const horizon = fs.readFileSync(path.join(outDir, 'world_horizon.glb'));
      const chunk = fs.readFileSync(path.join(outDir, 'chunks/c_0_0.glb'));
      return { manifestRaw, manifest: readWorldManifest(JSON.parse(manifestRaw)), horizon, chunk };
    };

    writeWaterCfg();
    const defA = await buildWater([]);
    assert.equal(defA.status, 0, JSON.stringify(defA.report));
    const defB = await buildWater([]);
    assert.equal(defB.status, 0, JSON.stringify(defB.report));
    const outA = readWaterOut(defA.report);
    const outB = readWaterOut(defB.report);
    assert.equal(outA.manifestRaw, outB.manifestRaw);
    assert.equal(Buffer.compare(outA.horizon, outB.horizon), 0);
    assert.equal(Buffer.compare(outA.chunk, outB.chunk), 0);

    const blocksRes = await buildWater(['--set', 'blocks.tilePx=64']);
    assert.equal(blocksRes.status, 0, JSON.stringify(blocksRes.report));
    const blocksOut = readWaterOut(blocksRes.report);
    assert.deepEqual(blocksOut.manifest.water, outA.manifest.water);
    assert.equal(blocksOut.manifest.waterFlowSpeed, outA.manifest.waterFlowSpeed);
    assert.equal(Buffer.compare(blocksOut.horizon, outA.horizon), 0);

    const riverId = outA.manifest.water!.find((w) => w.kind === 'stream' || w.kind === 'river')!.id;
    const eqDefault = await buildWater(['--set', 'water.clarity=0.7']);
    assert.equal(eqDefault.status, 0, JSON.stringify(eqDefault.report));
    const eqRiver = readWaterOut(eqDefault.report).manifest.water!.find((w) => w.id === riverId)!;
    assert.equal(eqRiver.clarity, 0.7);

    fs.writeFileSync(waterSourcePath, waterSource(`  water ${riverId} { clarity = 0.25; }\n`));
    writeWaterCfg({ water: { clarity: 0.4, waveHeight: 2.0, foamStrength: 1.2 } });
    const precRes = await buildWater(
      [
        '--set',
        'water.foamStrength=0',
        '--set',
        'water.causticsStrength=1.8',
        '--set',
        'water.flowSpeed=4',
      ],
      {
        ASHFOX_WATER_WAVE_HEIGHT: '2.5',
        ASHFOX_WATER_FOAM_STRENGTH: '1.5',
        ASHFOX_WATER_REFRACTION: '1.4',
      },
    );
    assert.equal(precRes.status, 0, JSON.stringify(precRes.report));
    const precOut = readWaterOut(precRes.report);
    assert.equal(precOut.manifest.waterFlowSpeed, 4);
    const seaIdx = precOut.manifest.water!.findIndex((w) => w.id === 'sea');
    const riverIdx = precOut.manifest.water!.findIndex((w) => w.id === riverId);
    const sea = precOut.manifest.water![seaIdx]!;
    const river = precOut.manifest.water![riverIdx]!;
    assert.equal(sea.clarity, 0.4);
    assert.equal(river.clarity, 0.25);
    for (const body of [sea, river]) {
      assert.equal(body.waveScale, 2.5);
      assert.equal(body.refractionStrength, 1.4);
      assert.equal(body.foamStrength, 0);
      assert.equal(body.causticStrength, 1.8);
    }
    const horizonDoc = parseGlbJson(precOut.horizon);
    const hPrims = horizonDoc.meshes!.find((m) => m.name === 'bay_horizon_water')!.primitives;
    const hMat = (idx: number) =>
      hPrims
        .map((p) => horizonDoc.materials![p.material ?? -1]!)
        .find((m) => m.extras?.ashfoxWater?.bodyIndex === idx)!;
    assert.equal(hMat(seaIdx).pbrMetallicRoughness?.baseColorFactor?.[3], 0.87);
    assert.equal(hMat(riverIdx).pbrMetallicRoughness?.baseColorFactor?.[3], 0.915);
    assert.equal(hMat(seaIdx).extras?.ashfoxWater?.flowSpeed, 4);
    const wRoot = new THREE.Group();
    wRoot.userData.worldMeta = precOut.manifest;
    const wMeshes: THREE.Mesh[] = [seaIdx, riverIdx].map((idx) => {
      const m = new THREE.MeshStandardMaterial({ name: 'world_water' });
      m.userData.ashfoxWater = hMat(idx).extras!.ashfoxWater;
      return new THREE.Mesh(new THREE.PlaneGeometry(4, 4), m);
    });
    wRoot.add(...wMeshes);
    const mounted = mountAshfoxWorldWater(wRoot);
    const uSea = (wMeshes[0]!.material as THREE.ShaderMaterial).uniforms;
    const uRiver = (wMeshes[1]!.material as THREE.ShaderMaterial).uniforms;
    assert.equal(uSea.uMotionSpeed!.value, 4);
    assert.equal(uSea.uClarity!.value, 0.4);
    assert.equal(uRiver.uClarity!.value, 0.25);
    assert.equal(uSea.uWaveHeight!.value, 2.5);
    assert.equal(uSea.uRefraction!.value, 1.4);
    assert.equal(uSea.uFoamStrength!.value, 0);
    assert.equal(uSea.uCausticsStrength!.value, 1.8);
    mounted.dispose();

    for (const [args, env] of [
      [['--set', 'water.waveHeight=4'], {}],
      [[], { ASHFOX_WATER_CLARITY: '1.5' }],
    ] as const) {
      const bad = await buildWater([...args], env);
      assert.equal(bad.status, 2);
      assert.equal(bad.report.diagnostics[0].code, 'cli.settings');
    }

    // World observation settings parity: workspace, caller-only, conflict, multi-view, no leakage.
    fs.writeFileSync(
      waterSourcePath,
      waterSource(
        `  preview default { camera = perspective; at = (28, 18, 36); target = (0, 6, 0); size = (64, 48); }\n` +
          `  preview alt { camera = perspective; at = (-28, 18, 36); target = (0, 6, 0); size = (64, 48); }\n` +
          `  preview map { camera = top; size = (64, 48); }\n`,
      ),
    );
    const inspectWorldBundle = (
      manifestJson: string,
      chunkBytes: Uint8Array,
      horizonBytes: Uint8Array,
    ) => {
      const manifest = readWorldManifest(JSON.parse(manifestJson));
      const doc = parseGlbJson(chunkBytes);
      const hasFlora = Boolean(doc.nodes?.some((n) => n.extras?.ashfoxRole === 'flora_ground'));
      const terrainMat = doc.materials?.find((m) => m.name === 'world_voxel_terrain_pbr');
      const waterMat = doc.materials?.find((m) => m.extras?.ashfoxWater !== undefined);
      const hDoc = parseGlbJson(horizonBytes);
      const hWaterMat = hDoc.materials?.find((m) => m.extras?.ashfoxWater !== undefined);
      return {
        manifestFlowSpeed: manifest.waterFlowSpeed,
        hasFlora,
        aoStrength: terrainMat?.occlusionTexture?.strength,
        chunkFlowSpeed: waterMat?.extras?.ashfoxWater?.flowSpeed,
        horizonFlowSpeed: hWaterMat?.extras?.ashfoxWater?.flowSpeed,
      };
    };
    const obsCases = [
      {
        name: 'workspace',
        ws: { world: { floraDensity: 0, aoStrength: 0 }, water: { flowSpeed: 2.5 } },
        caller: undefined,
        views: ['default'] as const,
        buildArgs: [] as string[],
        expected: { hasFlora: false, aoStrength: 0, flowSpeed: 2.5 },
      },
      {
        name: 'caller-only',
        ws: undefined,
        caller: { world: { floraDensity: 0, aoStrength: 0 }, water: { flowSpeed: 2.5 } },
        views: ['default'] as const,
        buildArgs: [
          '--set',
          'world.floraDensity=0',
          '--set',
          'world.aoStrength=0',
          '--set',
          'water.flowSpeed=2.5',
        ],
        expected: { hasFlora: false, aoStrength: 0, flowSpeed: 2.5 },
      },
      {
        name: 'conflict-multiview',
        ws: { world: { floraDensity: 0, aoStrength: 0 }, water: { flowSpeed: 2.5 } },
        caller: { world: { floraDensity: 1 }, water: { flowSpeed: 0 } },
        views: ['default', 'alt', 'map'] as const,
        buildArgs: ['--set', 'world.floraDensity=1', '--set', 'water.flowSpeed=0'],
        expected: { hasFlora: true, aoStrength: 0, flowSpeed: 0 },
      },
      {
        name: 'no-overrides-after',
        ws: undefined,
        caller: undefined,
        views: ['default'] as const,
        buildArgs: [] as string[],
        expected: { hasFlora: true, aoStrength: 0.65, flowSpeed: 1 },
      },
    ] as const;
    for (const tc of obsCases) {
      writeWaterCfg(tc.ws);
      const builtRes = await buildWater([...tc.buildArgs]);
      assert.equal(builtRes.status, 0, `${tc.name}: ${JSON.stringify(builtRes.report)}`);
      const builtOut = readWaterOut(builtRes.report);
      const builtInfo = inspectWorldBundle(builtOut.manifestRaw, builtOut.chunk, builtOut.horizon);
      assert.equal(builtInfo.hasFlora, tc.expected.hasFlora, `${tc.name} build flora`);
      assert.equal(builtInfo.aoStrength, tc.expected.aoStrength, `${tc.name} build ao`);
      assert.equal(builtInfo.manifestFlowSpeed, tc.expected.flowSpeed, `${tc.name} build flow`);

      const prepared = await prepareObservation(sealObservation({ file: waterSourcePath }), {
        previewViews: tc.views,
        ...(tc.caller ? { settings: tc.caller } : {}),
      });
      assert.ok(prepared.worldView, `${tc.name} worldView`);
      assert.equal(prepared.worldView.bundles.has('map'), false, `${tc.name} top view bundle`);
      for (const view of tc.views) {
        if (view === 'map') continue;
        const bundle = prepared.worldView.bundles.get(view);
        assert.ok(bundle, `${tc.name}/${view} bundle`);
        const obsInfo = inspectWorldBundle(
          bundle.manifestJson,
          bundle.chunks[0]!.glbBytes,
          bundle.horizonGlbBytes,
        );
        assert.deepEqual(obsInfo, builtInfo, `${tc.name}/${view} matches build`);
        assert.equal(
          Buffer.compare(Buffer.from(bundle.chunks[0]!.glbBytes), builtOut.chunk),
          0,
          `${tc.name}/${view} chunk GLB bytes match build`,
        );
        assert.equal(bundle.manifestJson, builtOut.manifestRaw, `${tc.name}/${view} manifest`);
      }
    }

    console.log(
      'Executable workspace: grouped starter, adapter, clean rebuild, invalid config and ambiguity pass',
    );
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
})();
