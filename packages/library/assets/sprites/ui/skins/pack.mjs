import ui from './ui.json' with { type: 'json' };

export const sources = [
  'windows/panel_base',
  'controls/plate_button',
  'hud/health',
  'windows/slot',
  'skins/equip',
];
const names = sources.map((source) => source.split('/')[1]);

export default {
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
  build: { directory: 'build' },
  exports: names.map((name) => ({
    name,
    entry: { packageName: 'kit', entryName: name },
    format: 'png',
    directory: 'exports/' + name,
  })),
  packs: [
    {
      name: 'skins',
      format: 'game_assets',
      directory: 'skins',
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
