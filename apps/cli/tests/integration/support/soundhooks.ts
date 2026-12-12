export const soundHooksParityConfig = {
  format: 'ashfox-workspace',
  version: 2,
  name: 'sound_hooks_parity',
  packages: [
    {
      name: 'shared',
      root: 'assets/module',
      manifest: {
        format: 'ashfox-package',
        version: 1,
        entries: [],
        modules: [{ subpath: './audio_hooks', path: 'audio_hooks.ashfox' }],
        dependencies: [],
      },
    },
    {
      name: 'sounds',
      root: 'assets/sounds',
      manifest: {
        format: 'ashfox-package',
        version: 1,
        entries: [{ name: 'leaf_steps', path: 'leaf_steps.ashfox' }],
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
      name: 'steps_wav',
      entry: { packageName: 'sounds', entryName: 'leaf_steps' },
      format: 'wav',
      directory: 'dist/sounds',
    },
  ],
};
