import assert from 'node:assert/strict';
import * as THREE from 'three';
import { createWorldLighting } from '../../../../packages/library/sdk/three/adapters/v185';
import { resolveUrbanNightLightProfile } from '../../src/compiler/world/fixtureLights';

// Colored non-flickering urban night point lights & maxLights = 16 pool.
const streetProf = resolveUrbanNightLightProfile(
  'modern_streetlight',
  'lantern',
  [10, 0, 12],
  'sl_1',
);
assert.ok(streetProf && ['#eef4ff', '#ffe6be'].includes(streetProf.color));
assert.equal(streetProf.flicker, 0, 'modern_streetlight must not flicker');

const neonColors = new Set<string>();
for (let i = 0; i < 18; i += 1) {
  const p = resolveUrbanNightLightProfile(
    'neon_sign_vertical',
    'neon_sign_vertical',
    [i * 5, 0, i * 3],
    `ns_${i}`,
  );
  assert.ok(p && p.flicker === 0, 'neon point light must stay completely steady (flicker === 0)');
  neonColors.add(p.color);
}
assert.deepEqual([...neonColors].sort(), ['#2ef2ff', '#ff4fd8', '#ffae33']);

const neonHoriz = resolveUrbanNightLightProfile(
  'neon_sign_horizontal',
  'neon_sign_horizontal',
  [6, 0, 8],
  'nsh_1',
);
assert.ok(neonHoriz && neonHoriz.flicker === 0);
const vendProf = resolveUrbanNightLightProfile(
  'vending_machine',
  'vending_machine',
  [4, 0, 8],
  'vm_1',
);
assert.ok(vendProf && vendProf.flicker === 0);

// Verify neon point light intensity stays steady across time ticks in worldLights.
const neonOnlyRoot = new THREE.Group();
const neonLighting = createWorldLighting(neonOnlyRoot, {
  defaultStage: 'night',
  timeStages: [],
  weatherPresets: [],
  nightLights: [
    {
      id: 'steady_neon',
      sourceKind: 'poi',
      fixture: 'neon',
      position: [0, 3, 0],
      color: '#2ef2ff',
      radius: 12,
      intensity: 34,
      flicker: neonHoriz.flicker,
    },
  ],
  atmosphereProfile: 'modern_urban',
  maxPointLights: 16,
});
const steadyCam = new THREE.PerspectiveCamera();
steadyCam.position.set(0, 3, 2);
steadyCam.updateMatrixWorld();
neonLighting.update(steadyCam, 0.1);
const neonLightObj = neonOnlyRoot
  .getObjectByName('ashfoxWorldLights')!
  .children.find((c) => c.visible) as THREE.PointLight;
const i0 = neonLightObj.intensity;
neonLighting.update(steadyCam, 0.37);
assert.equal(neonLightObj.intensity, i0, 'steady neon intensity must not oscillate');
neonLighting.update(steadyCam, 0.71);
assert.equal(neonLightObj.intensity, i0, 'steady neon intensity must remain constant');

const syntheticLights = Array.from({ length: 18 }, (_, i) => ({
  id: `urban_light_${i}`,
  sourceKind: 'poi',
  fixture: 'accent' as const,
  position: [i * 1.5, 3, 0] as const,
  color: i % 3 === 0 ? '#2ef2ff' : i % 3 === 1 ? '#ff4fd8' : '#eef4ff',
  radius: 40,
  intensity: 34,
  flicker: 0,
}));
const urbanRoot = new THREE.Group();
const urbanLighting = createWorldLighting(urbanRoot, {
  defaultStage: 'night',
  timeStages: [],
  weatherPresets: [],
  nightLights: syntheticLights,
  atmosphereProfile: 'modern_urban',
  maxPointLights: 16,
});
const cam = new THREE.PerspectiveCamera();
cam.position.set(12, 4, 2);
cam.updateMatrixWorld();
urbanLighting.update(cam, 0.1);
const activeUrban = urbanRoot
  .getObjectByName('ashfoxWorldLights')!
  .children.filter((c) => c.visible);
assert.equal(activeUrban.length, 16, 'modern_urban pool must activate up to 16 point lights');

// Verify medieval worldState omits urban fields and defaults to a 16-light pool.
const medievalRoot = new THREE.Group();
const medievalLighting = createWorldLighting(medievalRoot, {
  defaultStage: 'night',
  timeStages: [],
  weatherPresets: [],
  nightLights: syntheticLights,
});
medievalLighting.update(cam, 0.1);
const activeMedieval = medievalRoot
  .getObjectByName('ashfoxWorldLights')!
  .children.filter((c) => c.visible);
assert.equal(activeMedieval.length, 16, 'medieval pool defaults to 16 point lights');

console.log('worldcitylights: urban night light profiles, steady neon, 16-light pools ok');
