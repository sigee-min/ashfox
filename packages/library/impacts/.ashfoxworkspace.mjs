import { readdirSync } from 'node:fs';
const entries = readdirSync(new URL('./assets/sounds/', import.meta.url))
  .filter((path) => path.endsWith('.ashfox'))
  .sort()
  .map((path) => ({ name: path.split('.')[0], path }));
export default {
  format: 'ashfox-workspace',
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
    {
      name: 'combat',
      root: 'assets/sounds',
      manifest: {
        format: 'ashfox-package',
        version: 1,
        entries,
        modules: [],
        dependencies: [],
      },
    },
  ],
  include: ['assets/**/*.ashfox'],
  ignore: [],
  build: { directory: 'dist/build' },
  exports: entries.map(({ name }) => ({
    name,
    entry: { packageName: 'combat', entryName: name },
    format: 'wav',
    directory: 'dist/' + name,
  })),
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
      assets: entries.map(({ name }) => ({
        id: 'sfx.' + name,
        source: name,
        path: 'sounds/' + name,
      })),
    },
  ],
};
