import { NOON, makeStreetLamps } from './worldatmo';
import { THREE_TEST_PRELUDE } from './chromeHarness';

const noon = { ...NOON };
const golden = { ...NOON, stage: 'golden_hour', sunElevationDeg: 16 };
const night = { ...NOON, stage: 'night', sunElevationDeg: -14 };
export const worldState = {
  defaultStage: 'golden_hour' as const,
  timeStages: [noon, golden, night],
  weatherPresets: [],
  nightLights: makeStreetLamps(40),
  urbanStageLighting: true,
  maxPointLights: 32,
};

export const CSM_PAGE = `
import * as THREE from 'three';
import { LOOK_QUALITY_TIERS, type LookQualityTier } from './packages/library/sdk/spec/look';
import {
  createAshfoxRuntime,
  createAshfoxWorldAtmosphere,
  createWorldLighting,
} from './packages/library/sdk/three/adapters/v185';
import {
  SunVisibilityPass,
  getWorldSunVisibilityPass,
} from './packages/library/sdk/three/core/sunVisibility/index';

${THREE_TEST_PRELUDE}
`;

export const CSM_RENDERER = `
  const renderer = new THREE.WebGLRenderer({ antialias: false, preserveDrawingBuffer: true });
  renderer.setSize(64, 48);
  renderer.shadowMap.enabled = true;
  failOnShaderError(renderer);
  const gl = renderer.getContext();

  const expCam = new THREE.PerspectiveCamera(46, 64 / 48, 0.25, 500);
  expCam.position.set(48, 30, 60); expCam.lookAt(0, 10, 0); expCam.updateMatrixWorld(true);
`;
