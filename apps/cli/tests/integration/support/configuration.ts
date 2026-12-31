import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import type { AshfoxSettingsOverride } from '@ashfox/engine-core';
import {
  readRegionalIndex,
  type RegionalScene,
} from '../../../../../packages/library/sdk/spec/regionalIndex';
import { prepareObservation, sealObservation } from '../../../src/observe/prepare';
import { exportSpec, pkgSpec, runCliAsync, withTempDir, writeWorkspace } from './observecheck';

// Nothing here reads a pixel: the views state no size and the world covers little, so that the
// builds of these tests spend their time on the bounds and not on the ground around them.
const view = (name: string, x: number) =>
  `preview ${name} { camera = perspective; at = (${x}m, 24m, 40m); target = (0m, 6m, 0m); }`;
const WATER_WORLD = `ashfox 1
world bay { import "std/world/terrain/landscapes" as lands; seed = 7; block = 1m;
  eye_above = 32m; travel = (128m, 128m); projection_scale = 1;
  terrain ground { preset = lands.open_plain; size = (128m, 128m); }
  ${view('default', 30)}
  ${view('alt', -30)}
  preview map { camera = top; size = (64, 48); } }`;

export const createWaterFixture = (temp: string) => {
  const waterRoot = path.join(temp, 'water-settings-cli');
  const waterSourcePath = path.join(waterRoot, 'assets/worlds/bay.ashfox');
  const waterCfgPath = path.join(waterRoot, '.ashfoxworkspace');
  const writeWaterCfg = (settings?: Record<string, unknown>) =>
    writeWorkspace(waterRoot, {
      name: 'water_settings_cli',
      packages: [pkgSpec({ name: 'worlds', root: 'assets/worlds', entries: ['bay'] })],
      build: { directory: 'build/compiler' },
      exports: [exportSpec('bay', 'worlds', 'bay', 'glb', 'dist/bay')],
      files: { 'assets/worlds/bay.ashfox': WATER_WORLD },
      ...(settings ? { settings } : {}),
    });
  writeWaterCfg();
  const readWaterOut = (report: { result: { bundlePath: string } }) => {
    const directory = path.join(report.result.bundlePath, 'assets/bay');
    const current = fs.readFileSync(path.join(directory, 'current.json'), 'utf8');
    const { generation } = JSON.parse(current) as { generation: string };
    const scene = JSON.parse(
      fs.readFileSync(path.join(directory, 'generations', generation, 'scene.json'), 'utf8'),
    ) as RegionalScene;
    return { directory, generation, water: scene.water };
  };
  return { waterSourcePath, waterCfgPath, writeWaterCfg, readWaterOut };
};

/** Water builds under `temp`, each with its own directory and CLI process, so that they run at once. */
export const waterBuilds = (temp: string) => {
  const run = async (
    args: readonly string[],
    settings?: Record<string, unknown>,
    env: Record<string, string> = {},
  ) => {
    const made = createWaterFixture(fs.mkdtempSync(path.join(temp, 'build-')));
    made.writeWaterCfg(settings);
    // The runner has more tests than cores. Workers would only add their start to a small world.
    const res = await runCliAsync(['build', made.waterCfgPath, '--json', ...args], {
      env: { ...process.env, ASHFOX_JOBS: '1', ...env },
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

/** Speeds of the lake and the river of the fixture without settings. */
const PLAIN_FLOW = [0.1575, 0.45];

export const runObservationParity = async (
  tempPrefix: string,
  tc: ObservationParityCase,
  /** Settings observed first, so that the case is read in a process that has used others. */
  before?: Pick<ObservationParityCase, 'ws' | 'caller' | 'views'>,
) =>
  withTempDir(tempPrefix, async (temp) => {
    const { waterSourcePath, writeWaterCfg } = createWaterFixture(temp);
    const built = await waterBuilds(temp).built(tc.buildArgs, tc.ws);
    assert.deepEqual(
      built.water.map((body) => body.flowSpeedMps),
      PLAIN_FLOW.map((speed) => speed * tc.flowSpeed),
      'flow',
    );
    const index = path.join(built.directory, 'generations', built.generation, 'index.jsonl');
    const { tiles } = readRegionalIndex(fs.readFileSync(index, 'utf8'));
    const flora = [...tiles.values()].some((tile) =>
      tile.voxels?.materials.some(({ block }) => block === 'vegetation.short_grass'),
    );
    assert.equal(flora, !tc.bare, 'flora');

    const observe = async (state: Pick<ObservationParityCase, 'ws' | 'views' | 'caller'>) => {
      writeWaterCfg(state.ws);
      const { worldView } = await prepareObservation(sealObservation({ file: waterSourcePath }), {
        previewViews: state.views,
        ...(state.caller ? { settings: state.caller } : {}),
      });
      assert.ok(worldView);
      return worldView;
    };
    if (before) {
      const used = await observe(before);
      assert.notEqual(used.facts.generation, built.generation, 'observed before');
    }
    const { facts, files } = await observe(tc);
    assert.equal(facts.generation, built.generation, 'observed');
    for (const [name, bytes] of files) {
      assert.ok(fs.readFileSync(path.join(built.directory, name)).equals(bytes), name);
    }
    console.log(`World observation settings parity: ${tc.name} pass`);
  });
