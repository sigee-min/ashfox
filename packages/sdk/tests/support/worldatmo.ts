import { THREE_V185_SHADERS } from '../../../library/sdk/three/adapters/v185';
import { planetUniform } from '../../../library/sdk/three/core/worldAtmoStage';
import { resolveLook } from '../../../engine-core/src/compiler/look/resolve';
import { repoSource } from '../../../engine-core/tests/support/look';
import { cameraSpec } from '../../../engine-core/tests/support/defaults';
import { virtualLibraryLogicalPath } from '../../../engine-core/src/project/stdlib/resolve';
import fs from 'node:fs';
import path from 'node:path';
import type { CameraOverrides } from '../../../library/sdk/spec/camera';
import { createCameraResolver } from '../../../engine-core/src/compiler/camera/views';
import type { WorldAtmosphereWire } from '../../../library/sdk/spec/lookWire';
import type {
  AshfoxWorldNightLight,
  AshfoxWorldTimeStage,
} from '../../../library/sdk/three/core/worldTypes';

const { timeline, planet } = resolveLook('sunlit_voxel', 'world.ashfox', repoSource()).look;
// Standalone shader probes have no material to bind the four profile rows.
const optics = planetUniform(planet);
const rows = [0, 4, 8, 12].map((i) => 'vec4(' + optics.slice(i, i + 4).join(',') + ')');
export const WORLD_SKY_FRAGMENT_GLSL = THREE_V185_SHADERS.worldSkyFrag.replace(
  'uniform vec4 uPlanet[4];',
  'const vec4 uPlanet[4] = vec4[4](' + rows.join(',') + ');',
);
export const NOON: AshfoxWorldTimeStage = {
  ...timeline[1]!,
  sunElevationDeg: 48,
  sunAzimuthDeg: 210,
  skyColor: '#3f78c8',
  horizonColor: '#cfe4f7',
  fogColor: '#cfe4f7',
  fogDensity: 0.0012,
  ambientRgb: [0.86, 0.9, 0.98],
};

export const GOLDEN: AshfoxWorldTimeStage = {
  ...timeline[2]!,
  sunElevationDeg: 22,
  sunAzimuthDeg: 235,
  skyColor: '#485c8c',
  horizonColor: '#ffc280',
  fogColor: '#e8c49e',
  fogDensity: 0.0022,
  ambientRgb: [0.82, 0.72, 0.62],
};

export const NIGHT: AshfoxWorldTimeStage = {
  ...timeline[3]!,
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
  planet,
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
  grade: {},
  blockLightRgb: [255, 194, 122],
  nightEmissiveGain: 1,
  ...overrides,
});

export const noonWorld = {
  atmosphere: baseAtmosphere(),
  worldState: { defaultStage: NOON.stage, timeStages: [NOON] },
};

const resolveCamera = createCameraResolver(
  fs.readFileSync(
    path.resolve(__dirname, '../../../library/std/core/camera/presets.ashfox'),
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
    appearance: { id: 'street_lamp', weight: 4, halo: true },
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

/**
 * Page code for draws whose pixels no check reads. A draw of a material the last pattern names
 * still links, binds and submits, but shades nothing, which costs a software GPU seconds.
 */
export const UNREAD = `
const LIGHT_BAKES = /^(CubemapToCubeUV|PMREMGGXConvolution)$/;
const unreadDraws = (...renderers: THREE.WebGLRenderer[]) => {
  let unread: RegExp | undefined;
  for (const renderer of renderers) {
    const gl = renderer.getContext() as WebGL2RenderingContext, draw = renderer.renderBufferDirect;
    renderer.renderBufferDirect = (...args) => {
      const skip = unread?.test(args[3].name);
      if (skip) gl.enable(gl.RASTERIZER_DISCARD);
      draw.apply(renderer, args);
      if (skip) gl.disable(gl.RASTERIZER_DISCARD);
    };
  }
  return (names?: RegExp) => { unread = names; };
};
`;
