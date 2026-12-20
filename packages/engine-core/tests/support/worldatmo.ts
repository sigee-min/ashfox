import { cameraSpec } from './defaults';
import { virtualLibraryLogicalPath } from '../../src/project/stdlib/resolve';
import fs from 'node:fs';
import path from 'node:path';
import type { CameraOverrides } from '../../../../packages/library/sdk/spec/camera';
import { createCameraResolver } from '../../src/compiler/camera/views';
import type { WorldAtmosphereWire } from '../../../../packages/library/sdk/spec/worldManifest';
import type {
  AshfoxWorldNightLight,
  AshfoxWorldTimeStage,
} from '../../../../packages/library/sdk/three/core/worldTypes';

export const NOON: AshfoxWorldTimeStage = {
  stage: 'noon',
  sunElevationDeg: 48,
  sunAzimuthDeg: 210,
  skyColor: '#3f78c8',
  horizonColor: '#cfe4f7',
  fogColor: '#cfe4f7',
  fogDensity: 0.0012,
  ambientRgb: [0.86, 0.9, 0.98],
};

export const WEATHER_NOON: AshfoxWorldTimeStage = {
  stage: 'noon',
  sunElevationDeg: 55,
  sunAzimuthDeg: 180,
  skyColor: '#4c88d4',
  horizonColor: '#c4def5',
  fogColor: '#cfe4f7',
  fogDensity: 0.001,
  ambientRgb: [0.9, 0.92, 0.96],
};

export const GOLDEN: AshfoxWorldTimeStage = {
  stage: 'golden_hour',
  sunElevationDeg: 22,
  sunAzimuthDeg: 235,
  skyColor: '#485c8c',
  horizonColor: '#ffc280',
  fogColor: '#e8c49e',
  fogDensity: 0.0022,
  ambientRgb: [0.82, 0.72, 0.62],
};

export const NIGHT: AshfoxWorldTimeStage = {
  stage: 'night',
  sunElevationDeg: -14,
  sunAzimuthDeg: 315,
  skyColor: '#12182b',
  horizonColor: '#243052',
  fogColor: '#1d2642',
  fogDensity: 0.0028,
  ambientRgb: [0.24, 0.3, 0.46],
};

export const baseAtmosphere = (
  overrides: Partial<WorldAtmosphereWire> = {},
): WorldAtmosphereWire => ({
  preset: 'sunlit_voxel',
  sunElevationDeg: 48,
  sunAzimuthDeg: 210,
  sunKeyRgb: [1.12, 1.02, 0.86],
  skyBounceRgb: [0.28, 0.4, 0.64],
  groundBounceRgb: [122, 138, 82],
  fogColor: '#cfe4f7',
  fogDensity: 0.0012,
  fogHeightFalloff: 0.01,
  clouds: { altitude: 220, coverage: 0.32 },
  alpenglow: 0.25,
  mieHalo: 0.34,
  exposureEv: 0,
  grade: { warmRgb: [255, 226, 184], coolRgb: [168, 196, 236] },
  blockLightRgb: [255, 194, 122],
  nightEmissiveGain: 1,
  ...overrides,
});

const resolveCamera = createCameraResolver(
  fs.readFileSync(
    path.resolve(__dirname, '../../../../packages/library/std/core/camera/presets.ashfox'),
    'utf8',
  ),
  virtualLibraryLogicalPath(cameraSpec),
);

export const makeStreetLamps = (
  count = 40,
  extra: Partial<AshfoxWorldNightLight> = {},
): AshfoxWorldNightLight[] =>
  Array.from({ length: count }, (_, i) => ({
    id: `lamp_${i}`,
    sourceKind: 'poi',
    fixture: 'street_lamp',
    position: [i % 2 ? 3 : -3, 3, 6 + i * 1.2],
    color: '#ffc27a',
    radius: 12,
    intensity: 45,
    shadow: true,
    ...extra,
  }));

export const makeWeatherParticlePresets = () => {
  const base = {
    spawnRate: 20,
    lifetime: 2,
    sizeStart: 0.14,
    sizeEnd: 0.1,
    colorStart: '#ffffff',
    colorEnd: '#cccccc',
    alphaStart: 0.8,
    alphaEnd: 0,
    blend: 'alpha' as const,
    buoyancy: -0.2,
    drag: 0.5,
    windCoupling: 0.4,
    curlStrength: 0.2,
    lit: true,
    emissiveGain: 0,
    softFade: 0.2,
    sprite: 'cross_card' as const,
  };
  return {
    leaf_fall: { ...base },
    ember: {
      ...base,
      blend: 'additive' as const,
      buoyancy: 0.4,
      lit: false,
      sprite: 'puff' as const,
    },
    rain: { ...base, sprite: 'shard' as const, buoyancy: -14, lifetime: 0.7 },
    snow: { ...base, sprite: 'puff' as const, buoyancy: -1.4, lifetime: 4 },
    splash: { ...base, sprite: 'puff' as const, buoyancy: -8, lifetime: 0.35 },
  };
};

import { buildWorldGltfBundle } from '../../src/export/targets/gltf/world/worldGltf';
import { buildWorldHorizonGlb } from '../../src/export/targets/gltf/world/worldHorizon';
import { buildDeclaredCanopyGlb } from '../../src/export/targets/gltf/world/worldCanopy';
import { buildWorldManifestJson } from '../../src/export/targets/gltf/world/worldChunk';
import { compileWithStdLook } from './look';
import { parseWorldSource } from '../../src/project/world';

export const ATMO_PROBE_WORLD_SOURCE = `ashfox 1
world atmo_probe {
  terrain { size = 64u; chunk_size = 64u; seed = 7; edge = ocean; hydrology { rivers = 0; lakes = false; } }
  region peak { landform = ridged_spire; at = (0, 0); radius = 24; elevation = 24; climate = tundra; blend = 6; }
  region basin { landform = continent; at = (0, 0); radius = 44; elevation = 4; climate = temperate; blend = 0; }
}`;

export const compileWorldBundlePayload = (
  name: string,
  source: string,
  includeChunk = true,
  includeTextures = false,
) => {
  const file = `${name}.ashfox`;
  const world = compileWithStdLook(parseWorldSource(source, file), {
    structures: new Map(),
    models: new Map(),
    file,
  });
  if (!includeChunk && !includeTextures) {
    const canopy = buildDeclaredCanopyGlb(world);
    return {
      manifest: JSON.parse(buildWorldManifestJson(world, [], canopy !== undefined, [])) as Record<
        string,
        unknown
      >,
      horizonB64: Buffer.from(buildWorldHorizonGlb(world)).toString('base64'),
    };
  }
  const bundle = buildWorldGltfBundle(world);
  return {
    manifest: JSON.parse(bundle.manifestJson) as Record<string, unknown>,
    horizonB64: Buffer.from(bundle.horizonGlbBytes).toString('base64'),
    ...(includeChunk
      ? { chunkB64: Buffer.from(bundle.chunks[0]!.glbBytes).toString('base64') }
      : {}),
    ...(includeTextures
      ? {
          textures: bundle.textures.map(
            (t) => [t.path, Buffer.from(t.bytes).toString('base64')] as const,
          ),
        }
      : {}),
  };
};

export const testCamera = (ev = 0, overrides?: CameraOverrides) => {
  const camera = resolveCamera.resolve('world_spawn', ev, overrides);
  return {
    position: [0, 0, 0] as const,
    target: [0, 0, -4] as const,
    fovDeg: camera.fov,
    minDistance: 0.25,
    maxDistance: 100,
    camera,
  };
};
