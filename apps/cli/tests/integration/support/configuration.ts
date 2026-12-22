'use strict';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AshfoxSettingsOverride } from '@ashfox/engine-core';
import { readWorldManifest } from '../../../../../packages/library/sdk/spec/worldManifest';
import { parseGlbJson } from '../../../../../packages/engine-core/tests/support/glb';
import { prepareObservation, sealObservation } from '../../../src/observe/prepare';
import { CLI_BIN, commandOutput } from './observecheck';

export const waterSource = (extra = '') => `ashfox 1
world bay {
  terrain { size = 64u; chunk_size = 64u; seed = 7; edge = ocean; hydrology { rivers = 1; lakes = true; } }
  region peak { landform = ridged_spire; at = (0, 0); radius = 24; elevation = 48; climate = tundra; blend = 6; }
  region basin { landform = continent; at = (0, 0); radius = 44; elevation = 4; climate = temperate; blend = 0; }
${extra}}`;

export const createWaterFixture = (temp: string, extra = '') => {
  const waterRoot = path.join(temp, 'water-settings-cli');
  fs.mkdirSync(path.join(waterRoot, 'assets/worlds'), { recursive: true });
  const waterSourcePath = path.join(waterRoot, 'assets/worlds/bay.ashfox');
  fs.writeFileSync(waterSourcePath, waterSource(extra));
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
  const buildWater = async (args: string[], env: Record<string, string> = {}, cache = false) => {
    const flags = cache ? [] : ['--no-cache'];
    const opts = { timeout: 120000, executable: CLI_BIN, env: { ...process.env, ...env } };
    const res = await commandOutput(['build', waterCfgPath, '--json', ...flags, ...args], opts);
    return { status: res.status, report: JSON.parse(String(res.stdout)) };
  };
  const readWaterOut = (report: { result: { bundlePath: string } }) => {
    const outDir = path.join(report.result.bundlePath, 'assets/bay');
    const manifestRaw = fs.readFileSync(path.join(outDir, 'bay.world.json'), 'utf8');
    const horizon = fs.readFileSync(path.join(outDir, 'world_horizon.glb'));
    const chunk = fs.readFileSync(path.join(outDir, 'chunks/c_0_0.glb'));
    return { manifestRaw, manifest: readWorldManifest(JSON.parse(manifestRaw)), horizon, chunk };
  };
  return { waterSourcePath, writeWaterCfg, buildWater, readWaterOut };
};

interface ObservationParityCase {
  readonly name: string;
  readonly ws?: Record<string, unknown>;
  readonly caller?: AshfoxSettingsOverride;
  readonly views: readonly [string, ...string[]];
  readonly buildArgs: readonly string[];
  readonly expected: {
    readonly hasFlora: boolean;
    readonly aoStrength: number;
    readonly flowSpeed: number;
  };
}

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

export const runObservationParity = async (
  tempPrefix: string,
  obsCases: readonly ObservationParityCase[],
) => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), tempPrefix));
  try {
    const { waterSourcePath, writeWaterCfg, buildWater, readWaterOut } = createWaterFixture(
      temp,
      `  preview default { camera = perspective; at = (28, 18, 36); target = (0, 6, 0); size = (64, 48); }\n` +
        `  preview alt { camera = perspective; at = (-28, 18, 36); target = (0, 6, 0); size = (64, 48); }\n` +
        `  preview map { camera = top; size = (64, 48); }\n`,
    );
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
      `World observation settings parity: ${obsCases.map((tc) => tc.name).join(', ')} pass`,
    );
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
};
