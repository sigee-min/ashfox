'use strict';

/**
 * Spec contract of the SDK parity gate: every tuning key and uniform group
 * declared in `library/sdk/spec/` that each engine SDK must bind or stage in
 * `library/sdk/spec/adoption.json`.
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
  const { WORLD_AMBIENCE_TUNING } = loadTs('library/sdk/spec/ambience.ts');
  const { WORLD_AMBIENT_TUNING } = loadTs('library/sdk/spec/ambient.ts');
  const { WORLD_ATMO_TUNING } = loadTs('library/sdk/spec/atmo.ts');
  const { WORLD_WATER_TUNING } = loadTs('library/sdk/spec/water.ts');
  const { WETNESS_TUNING, WETNESS_UNIFORMS } = loadTs('library/sdk/spec/wetness.ts');
  const { LOOK_QUALITY_TIERS } = loadTs('library/sdk/spec/look.ts');
  const { SURFACE_CLASSES, SURFACE_TUNING } = loadTs('library/sdk/spec/surface.ts');
  const { WORLD_LIGHT_BAKE, WORLD_FACE_EDGE, WORLD_WATER_WIRE } = requireViaTsRegister(
    path.join(REPO_ROOT, 'library/sdk/spec/worldManifest.ts'),
  );
  return {
    ambience: keySpec(
      'WORLD_AMBIENCE_TUNING',
      'AmbienceTuningSpec',
      'library/sdk/spec/ambience.ts',
      WORLD_AMBIENCE_TUNING,
    ),
    ambient: keySpec(
      'WORLD_AMBIENT_TUNING',
      'AmbientTuningSpec',
      'library/sdk/spec/ambient.ts',
      WORLD_AMBIENT_TUNING,
    ),
    atmo: keySpec(
      'WORLD_ATMO_TUNING',
      'AtmoTuningSpec',
      'library/sdk/spec/atmo.ts',
      WORLD_ATMO_TUNING,
    ),
    water: keySpec(
      'WORLD_WATER_TUNING',
      'WaterTuningSpec',
      'library/sdk/spec/water.ts',
      WORLD_WATER_TUNING,
    ),
    wetness: keySpec(
      'WETNESS_TUNING',
      'WetnessTuningSpec',
      'library/sdk/spec/wetness.ts',
      WETNESS_TUNING,
    ),
    wetnessUniforms: {
      kind: 'uniform',
      source: 'WETNESS_UNIFORMS',
      symbols: Object.values(WETNESS_UNIFORMS),
    },
    look: keySpec(
      'LOOK_QUALITY_TIERS',
      'LookQualitySpec',
      'library/sdk/spec/look.ts',
      LOOK_QUALITY_TIERS.balanced,
    ),
    surfaceClasses: keySpec(
      'SURFACE_CLASSES',
      'SurfaceClassesSpec',
      'library/sdk/spec/surface.ts',
      SURFACE_CLASSES,
    ),
    surfaceClassProperties: keySpec(
      'SURFACE_CLASSES',
      'SurfaceClassSpec',
      'library/sdk/spec/surface.ts',
      SURFACE_CLASSES.stone,
    ),
    surfaceTuning: keySpec(
      'SURFACE_TUNING',
      'SurfaceTuningSpec',
      'library/sdk/spec/surface.ts',
      SURFACE_TUNING,
    ),
    lightBake: keySpec(
      'WORLD_LIGHT_BAKE',
      'WorldLightBakeSpec',
      'library/sdk/spec/worldManifest.ts',
      WORLD_LIGHT_BAKE,
    ),
    faceEdge: keySpec(
      'WORLD_FACE_EDGE',
      'WorldFaceEdgeSpec',
      'library/sdk/spec/worldManifest.ts',
      WORLD_FACE_EDGE,
    ),
    resolvedWater: keySpec(
      'WORLD_WATER_WIRE',
      'ResolvedWater',
      'library/sdk/spec/waterWire.ts',
      WORLD_WATER_WIRE,
    ),
  };
};

module.exports = Object.freeze({ REPO_ROOT, loadSpecContract, loadTs, requireViaTsRegister });
