// Project-owned build policy. Keep IDs stable when moving source files.
const groups = [
  {
    name: 'models',
    root: 'assets/models',
    format: 'glb',
    entries: [
      { name: 'climbing_gecko', path: 'climbing_gecko.ashfox' },
      { name: 'tideline_heron', path: 'tideline_heron.ashfox' },
    ],
    modules: [{ subpath: './climbing_gecko_finish', path: 'finishes/climbing_gecko.ashfox' }],
  },
  {
    name: 'quay',
    root: 'assets/module/quay',
    format: 'glb',
    entries: [],
    modules: [{ subpath: './quay', path: 'quay.ashfox' }],
  },
  {
    name: 'items',
    root: 'assets/sprites',
    format: 'png',
    entries: [{ name: 'wayfinder_dial', path: 'wayfinder_dial.ashfox' }],
    modules: [],
  },
  {
    name: 'sounds',
    root: 'assets/sounds',
    format: 'wav',
    entries: [{ name: 'glass_chime', path: 'glass_chime.ashfox' }],
    modules: [],
  },
  {
    name: 'structures',
    root: 'assets/structures',
    format: 'glb',
    entries: [{ name: 'tidal_observatory', path: 'tidal_observatory.ashfox' }],
    modules: [],
  },
];

export default {
  format: 'ashfox-workspace',
  version: 1,
  name: 'game-assets',
  libraries: [{ name: 'std' }],
  packages: groups.map((group) => ({
    name: group.name,
    root: group.root,
    manifest: {
      format: 'ashfox-package',
      version: 1,
      entries: group.entries,
      modules: group.modules,
      dependencies: group.dependencies ?? [],
    },
  })),
  include: ['assets/**/*.ashfox'],
  ignore: ['build/**'],
  build: { directory: 'build/assets/compiler' },
  exports: groups.flatMap((group) =>
    group.entries.map((entry) => ({
      name: `${group.name}_${entry.name}`,
      entry: { packageName: group.name, entryName: entry.name },
      format: group.format,
      directory: `build/assets/exports/${group.name}/${entry.name}`,
    })),
  ),
};
