import fs from 'node:fs';
import path from 'node:path';
import { readSnapshot } from '@ashfox/asset-build';
import { BEDROCK_ACTOR_SOURCE } from './actor';

const ROOT = path.resolve(__dirname, '../../../../..');
const fixtureSource = (group: string, name: string): string => {
  if (name === 'bedrock_actor') {
    return BEDROCK_ACTOR_SOURCE.replace(
      'model bedrock_actor {',
      'model bedrock_actor {\n  import "shared/tints" as local;',
    ).replace('#141820', 'local.CacheTint.tint');
  }
  if (name === 'mist_sky')
    return `ashfox 1
world mist_sky {
  terrain { size = 64u; chunk_size = 64u; chunk_quads = 16; seed = 5; hydrology { rivers = 0; lakes = false; } }
  region peak { landform = continent; at = (0, 0); radius = 96; elevation = 48; blend = 0; climate = temperate; }
}`;
  return fs
    .readFileSync(path.join(ROOT, 'docs/showcase/assets', group, `${name}.ashfox`), 'utf8')
    .replace(/  (?:import .* as quay;|place quay\.QuayBeacon .*})\n/g, '');
};

const writeSources = (directory: string, mode: 'build' | 'check') => {
  const groups = [
    { name: 'models', names: ['tideline_heron', 'bedrock_actor'], format: 'glb' },
    { name: 'sprites', names: ['stitched_panel', 'seed_pouch'], format: 'png' },
    { name: 'sounds', names: ['leaf_steps'], format: 'wav' },
    { name: 'structures', names: ['kiln_hall'], format: 'glb' },
    { name: 'vfx', names: ['firefly_spiral'], format: 'glb' },
    { name: 'worlds', names: ['mist_sky'], format: 'glb' },
  ].filter((group) => mode === 'build' || group.name === 'models' || group.name === 'sounds');
  for (const group of groups) {
    const dest = path.join(directory, 'assets', group.name);
    fs.mkdirSync(dest, { recursive: true });
    for (const name of group.names) {
      const source = fixtureSource(group.name, name);
      fs.writeFileSync(path.join(dest, `${name}.ashfox`), source);
    }
  }
  fs.mkdirSync(path.join(directory, 'assets/module/shared'), { recursive: true });
  fs.writeFileSync(
    path.join(directory, 'assets/module/shared/tints.ashfox'),
    'ashfox 1\nmodule tints { export design CacheTint { tint: color = #755033; } }\n',
  );
  // Leave one entry without a delivery target to exercise the build-check cache.
  const exports = groups.flatMap((group) =>
    group.names
      .filter((name) => name !== 'seed_pouch')
      .map((name) => ({
        name,
        entry: { packageName: group.name, entryName: name },
        format: group.format,
        directory: `dist/${name}`,
      })),
  );
  return { groups, exports };
};
export const fixture = (directory: string, mode: 'build' | 'check') => {
  const { groups, exports } = writeSources(directory, mode);
  const configuration = {
    format: 'ashfox-workspace',
    version: 1,
    name: 'cache_metadata',
    packages: [
      ...groups.map((group) => ({
        name: group.name,
        root: `assets/${group.name}`,
        manifest: {
          format: 'ashfox-package',
          version: 1,
          entries: group.names.map((name) => ({ name, path: `${name}.ashfox` })),
          modules: [],
          dependencies: group.name === 'models' ? [{ name: 'shared' }] : [],
        },
      })),
      {
        name: 'shared',
        root: 'assets/module/shared',
        manifest: {
          format: 'ashfox-package',
          version: 1,
          entries: [],
          modules: [{ subpath: './tints', path: 'tints.ashfox' }],
          dependencies: [],
        },
      },
    ],
    include: ['assets/**/*.ashfox'],
    ignore: [],
    build: { directory: 'dist/build' },
    exports,
    packs: [
      {
        name: 'game',
        format: 'game_assets',
        directory: 'dist/game',
        archive: true,
        audio: 'ogg',
        unitsPerMeter: 1,
        pixelsPerUnit: 16,
        spriteFilter: 'nearest',
        assets: exports
          .filter((entry) => ['models', 'sprites', 'sounds'].includes(entry.entry.packageName))
          .map((entry) => ({
            id: entry.name,
            source: entry.name,
            path: `assets/${entry.name}`,
          })),
      },
    ],
  };
  const target = path.join(directory, '.ashfoxworkspace');
  fs.writeFileSync(target, JSON.stringify(configuration));
  return readSnapshot(target);
};
