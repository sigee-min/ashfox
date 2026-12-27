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
// The type module supplies advances and the optional pair-specific left parts.
const font = new Set(run('library', 'std', 'show', 'sprite/ui/type').exports);
function glyph(c) {
  if (c === ' ') return null;
  return (
    (/[0-9]/.test(c) ? 'digit_' : c === c.toUpperCase() ? 'upper_' : 'lower_') + c.toLowerCase()
  );
}
for (const [name, text] of Object.entries(labels)) {
  const line = Array.from(text, glyph);
  const parts = line.map((id, i) => {
    if (!id) return '';
    const pair = id + '_before_' + line[i + 1];
    const offset = !i
      ? ''
      : line[i - 1]
        ? ` relative = g${i - 1}.advance;`
        : ` relative = g${i - 2}.advance; at = font.metrics.space;`;
    return `  part g${i} { use = font.${font.has(pair) ? pair : id};${offset} }`;
  });
  // Reserve the widest cells. The installed atlas trims the unused right margin.
  entry(
    'label_' + name,
    `ashfox 1
sprite label_${name} {
  import "std/sprite/ui/type" as font;
  profile = icon; canvas = (${line.length * 6 + 1}px, 8px);
${parts.join('\n')}
}
`,
  );
}
const crate = 'spruce_chest';
mkdirSync(root + '/assets/models', { recursive: true });
cpSync(
  '../../../../std/asset/furniture/spruce_chest.ashfox',
  root + '/assets/models/' + crate + '.ashfox',
);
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
          { name: crate, path: 'models/' + crate + '.ashfox' },
        ],
        modules: [{ subpath: './coast', path: 'sprites/coast.ashfox' }],
        dependencies: [],
      },
    },
  ],
  include: ['assets/**/*.ashfox'],
  ignore: [],
  build: { directory: 'dist/build' },
  exports: [...entries, { name: crate }].map(({ name }) => ({
    name,
    entry: { packageName: 'ui', entryName: name },
    format: name === crate ? 'glb' : 'png',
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
      assets: [
        ...entries.map(({ name }) => ({
          id: name,
          source: name,
          path: 'sprites/' + name,
        })),
        { id: crate, source: crate, path: 'models/' + crate },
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
