import { cpSync, rmSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';

const cli = resolve(process.argv[2]);
process.chdir(fileURLToPath(new URL('.', import.meta.url)));
const labels = JSON.parse(readFileSync('labels.json', 'utf8'));
const root = 'dist/source';
rmSync(root, { recursive: true, force: true });
mkdirSync(root + '/assets/sprites', { recursive: true });
const entries = [];
function entry(name, source) {
  const path = name + '.ashfox';
  entries.push({ name, path });
  writeFileSync(root + '/assets/sprites/' + path, source);
}
for (const family of ['windows', 'controls', 'hud', 'ux']) {
  for (const file of readdirSync('../' + family).sort()) {
    if (file.endsWith('.ashfox'))
      entry(file.slice(0, -7), readFileSync('../' + family + '/' + file));
  }
}
cpSync('coast.ashfox', root + '/assets/sprites/coast.ashfox');
entry('quay_map', readFileSync('quay.ashfox'));
const run = (...args) =>
  JSON.parse(
    execFileSync(process.execPath, [cli, ...args, '--json'], {
      cwd: root,
      encoding: 'utf8',
      maxBuffer: 16 * 1024 * 1024,
    }),
  ).result;
const crate = 'spruce_chest';
mkdirSync(root + '/assets/models', { recursive: true });
cpSync(
  '../../../../std/asset/furniture/spruce_chest.ashfox',
  root + '/assets/models/' + crate + '.ashfox',
);
const devices = [
  { name: crate, family: 'models', format: 'glb' },
  { name: 'signal_panel', family: 'models', format: 'glb' },
  { name: 'hinge_creak', family: 'sounds', format: 'wav' },
  { name: 'latch_clack', family: 'sounds', format: 'wav' },
  { name: 'spark', family: 'vfx', format: 'glb' },
];
for (const { family, name } of devices.slice(1)) {
  mkdirSync(root + '/assets/' + family, { recursive: true });
  const source = family === 'sounds' ? '../../../../std/asset/furniture' : 'devices';
  cpSync(source + '/' + name + '.ashfox', root + '/assets/' + family + '/' + name + '.ashfox');
}
const config = {
  format: 'ashfox-workspace',
  version: 1,
  name: 'quay',
  libraries: [{ name: 'std' }],
  packages: [
    {
      name: 'ui',
      root: 'assets',
      manifest: {
        format: 'ashfox-package',
        version: 1,
        entries: [
          ...entries.map(({ name, path }) => ({
            name,
            path: 'sprites/' + path,
          })),
          ...devices.map(({ name, family }) => ({
            name,
            path: family + '/' + name + '.ashfox',
          })),
        ],
        modules: [{ subpath: './coast', path: 'sprites/coast.ashfox' }],
        dependencies: [],
      },
    },
  ],
  include: ['assets/**/*.ashfox'],
  ignore: [],
  build: { directory: 'dist/build' },
  exports: [...entries, ...devices].map(({ name, format = 'png' }) => ({
    name,
    entry: { packageName: 'ui', entryName: name },
    format,
    directory: 'dist/exports/' + name,
  })),
  packs: [
    {
      name: 'quay',
      format: 'game_assets',
      directory: 'dist/quay',
      archive: false,
      audio: 'wav',
      unitsPerMeter: 1,
      pixelsPerUnit: 16,
      spriteFilter: 'nearest',
      ui: {
        palette: 'std/sprite/ui/themes',
        theme: 'dark_gold',
        themes: [{ id: 'dark_gold', spacing: { key_padding: 6 } }],
        roles: { panel: { sprite: 'panel_base', font: 'body', color: 'border.4', frame: 'ready' } },
        fonts: {
          korean: { source: 'std/sprite/ui/hangul' },
          body: {
            fallbacks: ['korean'],
            ranges: [[32, 126]],
            samples: ['항구 장비'],
            source: 'std/sprite/ui/type',
            labels: Object.fromEntries(
              Object.entries(labels).map(([key, value]) => ['label_' + key, value]),
            ),
          },
        },
      },
      assets: [
        ...entries.map(({ name }) => ({
          id: name,
          source: name,
          path: 'sprites/' + name,
        })),
        ...devices.map(({ name, family }) => ({
          id: name,
          source: name,
          path: family + '/' + name,
        })),
      ],
    },
  ],
};
writeFileSync(root + '/.ashfoxworkspace', JSON.stringify(config));
const build = run('build', '.ashfoxworkspace', '--sdk', 'three,bevy');
const checked = run('check', 'dist/build');
if (checked.bundleHash !== build.bundleHash) throw Error('The installed build changed');
const pack = build.exports.find((e) => e.id === 'quay');
for (const path of ['dist/game', 'dist/sdk']) rmSync(path, { recursive: true, force: true });
cpSync(pack.directory + '/game-assets', 'dist/game', { recursive: true });
cpSync(root + '/dist/build/sdk', 'dist/sdk', { recursive: true });
console.log(build.bundleHash, entries.length, 'sprites');
