import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  exportSpec,
  pkgSpec,
  REPO_ROOT,
  runCliBin,
  writeFiles,
  writeWorkspace,
} from './observecheck';

export const settingsBuild = (temp: string) => {
  const cfgDir = path.join(temp, 'cfg');
  const showcase = (rel: string) =>
    fs.readFileSync(path.join(REPO_ROOT, 'docs/showcase/assets', rel), 'utf8');
  const saltPanWorld = `ashfox 1
world salt_pan_fixture {
  import "std/world/terrain/landscapes" as land;
  seed = 417;
  block = 1m;
  eye_above = 32m;
  travel = (80m, 80m);
  projection_scale = 107;
  terrain ground { preset = land.green_coast; size = (64m, 64m); }
  preview flats { camera = perspective; at = (0m, 30m, 40m); target = (0m, 8m, 0m); }
}
`;
  writeFiles(cfgDir, {
    'assets/sprites/moss_brick.ashfox': showcase('sprites/moss_brick.ashfox'),
    'assets/sprites/seed_pouch.ashfox': showcase('sprites/seed_pouch.ashfox'),
    'assets/worlds/salt_pan_fixture.ashfox': saltPanWorld,
  });
  const wsPath = path.join(cfgDir, '.ashfoxworkspace');
  const writeWs = (settings?: Record<string, unknown>) =>
    writeWorkspace(cfgDir, {
      name: 'settings-overrides',
      ...(settings ? { settings } : {}),
      packages: [
        pkgSpec({ name: 'sprites', root: 'assets/sprites', entries: ['moss_brick', 'seed_pouch'] }),
        pkgSpec({
          name: 'worlds',
          root: 'assets/worlds',
          entries: ['salt_pan_fixture'],
        }),
      ],
      build: { directory: 'build' },
      exports: [
        exportSpec('moss_brick', 'sprites', 'moss_brick', 'png', 'dist/sprites/moss_brick'),
        exportSpec('seed_pouch', 'sprites', 'seed_pouch', 'png', 'dist/sprites/seed_pouch'),
        exportSpec(
          'salt_pan_fixture',
          'worlds',
          'salt_pan_fixture',
          'glb',
          'dist/worlds/salt_pan_fixture',
        ),
      ].filter(({ entry }) => !settings?.audit || entry.packageName === 'sprites'),
    });
  const cliBuild = (extraArgs: readonly string[] = [], extraEnv: Record<string, string> = {}) => {
    const res = runCliBin(['build', wsPath, '--json', ...extraArgs], {
      env: { ...process.env, ...extraEnv },
    });
    assert.equal(res.signal, null, res.stderr);
    return { status: res.status, report: JSON.parse(res.stdout) };
  };
  return { writeWs, cliBuild };
};
