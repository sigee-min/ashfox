import { execFileSync } from 'node:child_process';
import { cpSync, copyFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const cli = resolve(process.argv[2]);
process.chdir(fileURLToPath(new URL('.', import.meta.url)));
const root = 'dist/source';
mkdirSync(root + '/assets/sprites', { recursive: true });
const names = ['panel_base', 'plate_button', 'health', 'slot', 'equip'];
for (const file of ['windows/panel_base', 'controls/plate_button', 'hud/health', 'windows/slot']) {
  copyFileSync(
    '../' + file + '.ashfox',
    root + '/assets/sprites/' + file.split('/')[1] + '.ashfox',
  );
}
copyFileSync('equip.ashfox', root + '/assets/sprites/equip.ashfox');
const ui = JSON.parse(readFileSync('ui.json', 'utf8'));
const config = {
  format: 'ashfox-workspace',
  version: 1,
  name: 'skins',
  libraries: [{ name: 'std' }],
  packages: [
    {
      name: 'kit',
      root: 'assets/sprites',
      manifest: {
        format: 'ashfox-package',
        version: 1,
        entries: names.map((name) => ({ name, path: name + '.ashfox' })),
        modules: [],
        dependencies: [],
      },
    },
  ],
  include: ['assets/**/*.ashfox'],
  ignore: [],
  build: { directory: 'dist/build' },
  exports: names.map((name) => ({
    name,
    entry: { packageName: 'kit', entryName: name },
    format: 'png',
    directory: 'dist/exports/' + name,
  })),
  packs: [
    {
      name: 'skins',
      format: 'game_assets',
      directory: 'dist/skins',
      archive: false,
      audio: 'wav',
      unitsPerMeter: 1,
      pixelsPerUnit: 16,
      spriteFilter: 'nearest',
      assets: names.map((name) => ({ id: name, source: name, path: 'sprites/' + name })),
      ui,
    },
  ],
};
writeFileSync(root + '/.ashfoxworkspace', JSON.stringify(config, null, 2));
function run(...args) {
  return JSON.parse(
    execFileSync(process.execPath, [cli, ...args, '--json'], { cwd: root, encoding: 'utf8' }),
  ).result;
}
const build = run('build', '.ashfoxworkspace');
if (run('check', 'dist/build').bundleHash !== build.bundleHash)
  throw Error('Pack verification failed');
const pack = build.exports.find((e) => e.id === 'skins');
cpSync(pack.directory + '/game-assets', 'dist/game', { recursive: true });
