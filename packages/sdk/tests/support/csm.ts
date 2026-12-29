import assert from 'node:assert/strict';
import { NOON, makeStreetLamps } from './worldatmo';
import { THREE_TEST_PRELUDE } from '../../../engine-core/tests/support/chromeHarness';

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

import { openRegionalSource } from './packages/library/sdk/three/core/regionalSource';
async function publishedHalls(fetchFn) {
  const source = await openRegionalSource('current.json', { fetchFn });
  const lots = [];
  for (const tile of source.index.tiles.values()) {
    if (tile.level || !tile.sections.placements) continue;
    const sections = await source.sections(tile, ['placements']);
    lots.push(...JSON.parse(new TextDecoder().decode(sections.get('placements'))));
  }
  return lots.filter(p => source.index.header.archetypes[p.archetype].id === 'kit.hall');
}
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

export const CSM_MOUNT = `
  // A world of its own runtime, its root meta overridden before the atmosphere reads it.
  const mount = async (scene: THREE.Scene, over: Record<string, unknown>, device = renderer) => {
    const rt = createAshfoxRuntime({ scene, camera: expCam, fetchFn });
    const world = await rt.loadWorld('current.json', { renderer: device, transcoder, enableAtmosphere: false, lighting: { maxLights: 2, shadowLights: 0 } });
    await world.streamAround(expCam);
    Object.assign(world.root.userData.worldMeta, over);
    return { rt, world };
  };
`;

export const eqVec = (got: number[] | null, exp: number[], label: string) => {
  assert.ok(got && got.length === exp.length, `${label} missing`);
  for (let i = 0; i < exp.length; i++)
    assert.ok(Math.abs(got[i]! - exp[i]!) < 1e-4, `${label}[${i}]: ${got[i]} vs ${exp[i]}`);
};
