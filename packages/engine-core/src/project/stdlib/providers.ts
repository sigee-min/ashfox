/** Bundled source packages. Each source under the provider root exports its relative subpath. */
export const providers = [
  {
    name: 'std',
    root: 'library/std',
    manifest: {
      format: 'ashfox-package',
      version: 1,
      entries: [],
      dependencies: [],
      defaults: {
        look: './core/look/presets',
        ambient: './core/vfx/ambient',
        camera: './core/camera/presets',
        water: './core/water/presets',
        ambience: './core/ambience/presets',
        vfx_textures: './vfx/textures',
        fixtures: './world/dressing/fixtures',
        terrain_surfaces: './world/surface/terrain',
        structure_surfaces: './world/surface/structure',
        sound: './sound/bank/standard',
      },
    },
  },
] as const;
