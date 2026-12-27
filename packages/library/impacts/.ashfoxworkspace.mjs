import { readdirSync } from 'node:fs';
const sources = [
  { name: 'combat', folder: 'sounds', prefix: 'sfx', format: 'wav' },
  { name: 'effects', folder: 'vfx', prefix: 'vfx', format: 'glb' },
].map((source) => ({
  ...source,
  entries: readdirSync(new URL(`./assets/${source.folder}/`, import.meta.url))
    .filter((path) => path.endsWith('.ashfox'))
    .sort()
    .map((path) => ({ name: path.split('.')[0], path })),
}));
export default {
  format: 'ashfox-workspace',
  libraries: [{ name: 'std' }],
  version: 1,
  name: 'impacts',
  packages: [
    {
      name: 'responses',
      root: 'assets/module',
      manifest: {
        format: 'ashfox-package',
        version: 1,
        entries: [],
        modules: [{ subpath: './hits', path: 'hits.ashfox' }],
        dependencies: [],
      },
    },
    ...sources.map(({ name, folder, entries }) => ({
      name,
      root: 'assets/' + folder,
      manifest: {
        format: 'ashfox-package',
        version: 1,
        entries,
        modules: [],
        dependencies: [],
      },
    })),
  ],
  include: ['assets/**/*.ashfox'],
  ignore: [],
  build: { directory: 'dist/build' },
  exports: sources.flatMap(({ name: packageName, format, entries }) =>
    entries.map(({ name }) => ({
      name,
      entry: { packageName, entryName: name },
      format,
      directory: 'dist/' + name,
    })),
  ),
  packs: [
    {
      name: 'impacts',
      impacts: 'responses/hits',
      format: 'game_assets',
      directory: 'dist/game',
      archive: false,
      audio: 'wav',
      unitsPerMeter: 1,
      pixelsPerUnit: 16,
      spriteFilter: 'nearest',
      assets: sources.flatMap(({ prefix, folder, entries }) =>
        entries.map(({ name }) => ({
          id: prefix + '.' + name,
          source: name,
          path: folder + '/' + name,
        })),
      ),
    },
  ],
};
