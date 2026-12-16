'use strict';

/**
 * Spec contract of the SDK parity gate: every tuning key and uniform group
 * declared in `packages/library/sdk/spec/` that each engine SDK must bind or stage in
 * `packages/library/sdk/spec/adoption.json`.
 */

const path = require('node:path');

const REPO_ROOT = path.resolve(__dirname, '..', '..');

const loadTs = (file) => require(path.join(REPO_ROOT, file));

/** Requires `absPath` through the CommonJS `tsRegister` hook (it follows extensionless imports). */
const requireViaTsRegister = (absPath) => {
  require('../tests/tsRegister').register();
  return require(absPath);
};

const keySpec = (source, specType, specFile, obj) => ({
  kind: 'key',
  source,
  specType,
  specFile,
  symbols: Object.keys(obj),
});

const loadSpecContract = () => {
  const { WORLD_AMBIENCE_TUNING } = loadTs('packages/library/sdk/spec/ambience.ts');
  const { VOLUMETRIC, WEATHER_TUNING, WORLD_AMBIENT_TUNING } = loadTs(
    'packages/library/sdk/spec/ambient.ts',
  );
  const { WORLD_ATMO_TUNING } = loadTs('packages/library/sdk/spec/atmo.ts');
  const { WORLD_WATER_TUNING } = loadTs('packages/library/sdk/spec/water.ts');
  const { WETNESS_TUNING, WETNESS_UNIFORMS } = loadTs('packages/library/sdk/spec/wetness.ts');
  const { computeCsmSplits } = requireViaTsRegister(
    path.join(REPO_ROOT, 'packages/library/sdk/three/core/worldAtmoMath.ts'),
  );
  const { LOOK_QUALITY_TIERS, urpQuality } = loadTs('packages/library/sdk/spec/look.ts');
  const { SURFACE_CLASSES, SURFACE_TUNING } = loadTs('packages/library/sdk/spec/surface.ts');
  const { WORLD_LIGHT_BAKE, WORLD_FACE_EDGE, WORLD_WATER_WIRE } = requireViaTsRegister(
    path.join(REPO_ROOT, 'packages/library/sdk/spec/worldManifest.ts'),
  );
  return {
    ambience: keySpec(
      'WORLD_AMBIENCE_TUNING',
      'AmbienceTuningSpec',
      'packages/library/sdk/spec/ambience.ts',
      WORLD_AMBIENCE_TUNING,
    ),
    ambient: {
      unityProjection: WORLD_AMBIENT_TUNING,
      ...keySpec(
        'WORLD_AMBIENT_TUNING',
        'AmbientTuningSpec',
        'packages/library/sdk/spec/ambient.ts',
        WORLD_AMBIENT_TUNING,
      ),
    },
    volumetric: {
      unityProjection: VOLUMETRIC,
      ...keySpec(
        'VOLUMETRIC',
        'VolumetricSpec',
        'packages/library/sdk/spec/ambient.ts',
        VOLUMETRIC,
      ),
    },
    weather: {
      godotProjection: WEATHER_TUNING,
      unityProjection: WEATHER_TUNING,
      ...keySpec(
        'WEATHER_TUNING',
        'WeatherTuningSpec',
        'packages/library/sdk/spec/ambient.ts',
        WEATHER_TUNING,
      ),
    },
    atmo: {
      godotProjection: WORLD_ATMO_TUNING,
      unityProjection: WORLD_ATMO_TUNING,
      ...keySpec(
        'WORLD_ATMO_TUNING',
        'AtmoTuningSpec',
        'packages/library/sdk/spec/atmo.ts',
        WORLD_ATMO_TUNING,
      ),
    },
    water: keySpec(
      'WORLD_WATER_TUNING',
      'WaterTuningSpec',
      'packages/library/sdk/spec/water.ts',
      WORLD_WATER_TUNING,
    ),
    wetness: keySpec(
      'WETNESS_TUNING',
      'WetnessTuningSpec',
      'packages/library/sdk/spec/wetness.ts',
      WETNESS_TUNING,
    ),
    wetnessUniforms: {
      kind: 'uniform',
      source: 'WETNESS_UNIFORMS',
      symbols: Object.values(WETNESS_UNIFORMS),
    },
    look: {
      godotProjection: LOOK_QUALITY_TIERS,
      unityProjection: Object.fromEntries(
        Object.entries(LOOK_QUALITY_TIERS).map(([name, tier]) => {
          const splits = [];
          computeCsmSplits(tier.csmCascades, 0, tier.csmMaxFar, splits);
          return [name, urpQuality(tier, splits)];
        }),
      ),
      ...keySpec(
        'LOOK_QUALITY_TIERS',
        'LookQualitySpec',
        'packages/library/sdk/spec/look.ts',
        LOOK_QUALITY_TIERS.balanced,
      ),
    },
    surfaceClasses: keySpec(
      'SURFACE_CLASSES',
      'SurfaceClassesSpec',
      'packages/library/sdk/spec/surface.ts',
      SURFACE_CLASSES,
    ),
    surfaceClassProperties: keySpec(
      'SURFACE_CLASSES',
      'SurfaceClassSpec',
      'packages/library/sdk/spec/surface.ts',
      SURFACE_CLASSES.stone,
    ),
    surfaceTuning: keySpec(
      'SURFACE_TUNING',
      'SurfaceTuningSpec',
      'packages/library/sdk/spec/surface.ts',
      SURFACE_TUNING,
    ),
    lightBake: keySpec(
      'WORLD_LIGHT_BAKE',
      'WorldLightBakeSpec',
      'packages/library/sdk/spec/worldManifest.ts',
      WORLD_LIGHT_BAKE,
    ),
    faceEdge: keySpec(
      'WORLD_FACE_EDGE',
      'WorldFaceEdgeSpec',
      'packages/library/sdk/spec/worldManifest.ts',
      WORLD_FACE_EDGE,
    ),
    resolvedWater: keySpec(
      'WORLD_WATER_WIRE',
      'ResolvedWater',
      'packages/library/sdk/spec/waterWire.ts',
      WORLD_WATER_WIRE,
    ),
  };
};

module.exports = Object.freeze({ REPO_ROOT, loadSpecContract, loadTs, requireViaTsRegister });
