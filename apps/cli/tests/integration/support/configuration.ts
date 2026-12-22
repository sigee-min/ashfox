'use strict';
import fs from 'node:fs';
import path from 'node:path';
import { readWorldManifest } from '../../../../../packages/library/sdk/spec/worldManifest';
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
