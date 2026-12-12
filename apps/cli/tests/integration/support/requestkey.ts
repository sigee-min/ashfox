'use strict';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import type { Receipt } from '../../../../../packages/asset-build/src/bundle/contract';
import { verifyBundle } from '../../../../../packages/asset-build/src/node/verify';

const CLI = path.join(__dirname, '../../../dist/ashfox.cjs');

const WORLD_SOURCE = `ashfox 1
world probe {
  terrain {
    size = 64u;
    chunk_size = 64u;
    streaming = true;
    sea_level = 0;
    ocean_floor = -16;
    seed = 23;
    erosion { hydraulic = 0.4; thermal = 0.25; }
    hydrology { rivers = 1; lakes = false; }
  }
  look { preset = golden_hour; sun_elevation = 18deg; sun_azimuth = 220deg; }
  region meadow { landform = basin; at = (-8, 6); radius = 32; elevation = 20; climate = temperate; blend = 8; }
}
`;

export interface CliBuildResult {
  readonly requestKey: string;
  readonly bundleHash: string;
  readonly bundlePath: string;
  readonly receipt: Receipt;
}

export const writeWorldWorkspace = (
  dir: string,
  settings?: Readonly<Record<string, unknown>>,
): string => {
  const worldDir = path.join(dir, 'assets/worlds');
  fs.mkdirSync(worldDir, { recursive: true });
  fs.writeFileSync(path.join(worldDir, 'probe.ashfox'), WORLD_SOURCE);
  const configPath = path.join(dir, '.ashfoxworkspace');
  fs.writeFileSync(
    configPath,
    JSON.stringify({
      format: 'ashfox-workspace',
      version: 1,
      name: 'request-key-probe',
      packages: [
        {
          name: 'worlds',
          root: 'assets/worlds',
          manifest: {
            format: 'ashfox-package',
            version: 1,
            entries: [{ name: 'probe', path: 'probe.ashfox' }],
            modules: [],
            dependencies: [],
          },
        },
      ],
      include: ['assets/**/*.ashfox'],
      ignore: [],
      build: { directory: 'dist/build' },
      exports: [
        {
          name: 'probe',
          entry: { packageName: 'worlds', entryName: 'probe' },
          format: 'glb',
          directory: 'dist/probe',
        },
      ],
      ...(settings ? { settings } : {}),
    }),
  );
  return configPath;
};

export const runCliBuild = (
  configPath: string,
  extraArgs: readonly string[] = [],
  extraEnv: Record<string, string | undefined> = {},
): CliBuildResult => {
  const env: NodeJS.ProcessEnv = { ...process.env, ASHFOX_JOBS: '1' };
  for (const [key, value] of Object.entries(extraEnv)) {
    if (value === undefined) delete env[key];
    else env[key] = value;
  }
  const child = spawnSync(process.execPath, [CLI, 'build', configPath, '--json', ...extraArgs], {
    encoding: 'utf8',
    timeout: 120000,
    env,
  });
  assert.equal(child.status, 0, child.stdout + child.stderr);
  const parsed = JSON.parse(child.stdout) as {
    readonly ok: boolean;
    readonly result: {
      readonly requestKey: string;
      readonly bundleHash: string;
      readonly bundlePath: string;
    };
  };
  assert.equal(parsed.ok, true);
  const verified = verifyBundle(parsed.result.bundlePath, parsed.result.bundleHash);
  assert.equal(verified.receipt.requestKey, parsed.result.requestKey);
  return { ...parsed.result, receipt: verified.receipt };
};
