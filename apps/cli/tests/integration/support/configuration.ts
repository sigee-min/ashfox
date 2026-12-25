import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AshfoxSettingsOverride } from '@ashfox/engine-core';
import type { RegionalScene } from '../../../../../packages/library/sdk/spec/regionalIndex';
import { Worker } from 'node:worker_threads';
import { once } from 'node:events';
import type { Prepared } from '../../../src/observe/contract';
import { sealObservation } from '../../../src/observe/prepare';
import { CLI_BIN, commandOutput, runCliAsync } from './observecheck';

// Nothing here reads a pixel: the views state no size and the world covers little, so that the
// builds of these tests spend their time on the bounds and not on the ground around them.
const view = (name: string, x: number) =>
  `preview ${name} { camera = perspective; at = (${x}m, 24m, 40m); target = (0m, 6m, 0m); }`;
const WATER_WORLD = `ashfox 1
world bay { import "std/world/terrain/landscapes" as lands; seed = 7; block = 1m;
  eye_above = 32m; travel = (128m, 128m); projection_scale = 1;
  terrain ground { preset = lands.green_coast; size = (128m, 128m); }
  ${view('default', 30)}
  ${view('alt', -30)}
  preview map { camera = top; size = (64, 48); } }`;

export const createWaterFixture = (temp: string) => {
  const waterRoot = path.join(temp, 'water-settings-cli');
  fs.mkdirSync(path.join(waterRoot, 'assets/worlds'), { recursive: true });
  const waterSourcePath = path.join(waterRoot, 'assets/worlds/bay.ashfox');
  fs.writeFileSync(waterSourcePath, WATER_WORLD);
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
  const buildWater = async (args: string[], env: Record<string, string> = {}) => {
    const opts = { timeout: 120000, executable: CLI_BIN, env: { ...process.env, ...env } };
    const res = await commandOutput(['build', waterCfgPath, '--json', ...args], opts);
    return { status: res.status, report: JSON.parse(String(res.stdout)) };
  };
  const readWaterOut = (report: { result: { bundlePath: string } }) => {
    const directory = path.join(report.result.bundlePath, 'assets/bay');
    const current = fs.readFileSync(path.join(directory, 'current.json'), 'utf8');
    const { generation } = JSON.parse(current) as { generation: string };
    const scene = JSON.parse(
      fs.readFileSync(path.join(directory, 'generations', generation, 'scene.json'), 'utf8'),
    ) as RegionalScene;
    return { directory, generation, water: scene.water };
  };
  return { waterSourcePath, waterCfgPath, writeWaterCfg, buildWater, readWaterOut };
};

/**
 * Water builds under `temp`, each with its own directory and CLI process, so that they run at once;
 * `commandOutput` runs one command after another.
 */
export const waterBuilds = (temp: string) => {
  const run = async (
    args: readonly string[],
    settings?: Record<string, unknown>,
    env: Record<string, string> = {},
  ) => {
    const made = createWaterFixture(fs.mkdtempSync(path.join(temp, 'build-')));
    made.writeWaterCfg(settings);
    const res = await runCliAsync(['build', made.waterCfgPath, '--json', ...args], {
      env: { ...process.env, ...env },
    });
    const report = JSON.parse(String(res.stdout));
    return { status: res.status, report, read: () => made.readWaterOut(report) };
  };
  const built = async (...request: Parameters<typeof run>) => {
    const res = await run(...request);
    assert.equal(res.status, 0, JSON.stringify(res.report));
    return res.read();
  };
  return { run, built };
};

interface ObservationParityCase {
  readonly name: string;
  readonly ws?: Record<string, unknown>;
  readonly caller?: AshfoxSettingsOverride;
  readonly views: readonly [string, ...string[]];
  readonly buildArgs: readonly string[];
  /** The stated speed: a factor on the flow of every water body. */
  readonly flowSpeed: number;
  /** Whether the settings change the flora, so the world differs from the plain one. */
  readonly bare: boolean;
}

export const runObservationParity = async (
  tempPrefix: string,
  obsCases: readonly [ObservationParityCase, ...ObservationParityCase[]],
) => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), tempPrefix));
  try {
    const { waterSourcePath, writeWaterCfg, buildWater, readWaterOut } = createWaterFixture(temp);
    // Seal each workspace before changing it. One observer runs every case in order,
    // including the reset, while the CLI builds in the same order on one cache.
    const workerData = obsCases.map(({ ws, views, caller }) => {
      writeWaterCfg(ws);
      return [
        sealObservation({ file: waterSourcePath }),
        { previewViews: views, ...(caller ? { settings: caller } : {}) },
      ];
    });
    const observer = new Worker(require.resolve('./waterviews.js'), { workerData });
    const build = async (tc: ObservationParityCase) => {
      writeWaterCfg(tc.ws);
      const builtRes = await buildWater([...tc.buildArgs]);
      assert.equal(builtRes.status, 0, `${tc.name}: ${JSON.stringify(builtRes.report)}`);
      return readWaterOut(builtRes.report);
    };
    const firstBuilds = async () => {
      writeWaterCfg();
      return [readWaterOut((await buildWater([])).report), await build(obsCases[0])] as const;
    };
    const [[views], [plain, first]] = await Promise.all([
      once(observer, 'message'),
      firstBuilds(),
    ]).finally(() => observer.terminate());
    for (const [i, tc] of obsCases.entries()) {
      const built = i === 0 ? first : await build(tc);
      assert.deepEqual(
        built.water.map((body) => body.flowSpeedMps),
        plain.water.map((body) => body.flowSpeedMps * tc.flowSpeed),
        `${tc.name} flow`,
      );
      assert.equal(built.generation === plain.generation, !tc.bare && tc.flowSpeed === 1, tc.name);

      const view: Prepared['worldView'] = views[i];
      assert.ok(view, `${tc.name} worldView`);
      assert.equal(view.facts.generation, built.generation, `${tc.name} observed`);
      for (const [name, bytes] of view.files) {
        assert.ok(fs.readFileSync(path.join(built.directory, name)).equals(bytes), name);
      }
    }
    console.log(
      `World observation settings parity: ${obsCases.map((tc) => tc.name).join(', ')} pass`,
    );
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
};
