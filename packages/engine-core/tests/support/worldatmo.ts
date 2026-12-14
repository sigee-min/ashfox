import { cameraSpec } from './defaults';
import { virtualLibraryLogicalPath } from '../../src/project/stdlib/resolve';
import fs from 'node:fs';
import path from 'node:path';
import type { CameraOverrides } from '../../../../packages/library/sdk/spec/camera';
import { createCameraResolver } from '../../src/compiler/camera/resolve';
import type { WorldAtmosphereWire } from '../../../../packages/library/sdk/spec/worldManifest';
import type { AshfoxWorldTimeStage } from '../../../../packages/library/sdk/three/core/worldTypes';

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
  grade: { warmRgb: [255, 226, 184], coolRgb: [168, 196, 236], contrast: 1.1, saturation: 1.1 },
  bloom: { threshold: 0.88, intensity: 0.25 },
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
