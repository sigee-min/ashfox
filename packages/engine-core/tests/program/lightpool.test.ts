import assert from 'node:assert/strict';
import * as THREE from 'three';
import {
  LIGHT_ACTIVE_RANGE_M,
  binWorldLights,
  createWorldLighting,
  lampGlowLevel,
  selectNearbyLights,
} from '../../../../library/sdk/three/v185/worldLights';
import type { AshfoxWorldNightLight } from '../../../../library/sdk/three/v185/worldTypes';

const light = (
  id: string,
  fixture: string,
  position: readonly [number, number, number],
): AshfoxWorldNightLight => ({
  id,
  sourceKind: 'poi',
  fixture,
  position,
  color: '#ffd28a',
  radius: 15,
  intensity: 52,
  shadow: true,
});

/** An avenue down +Z: lamps 25-60 m ahead, as many behind, and interiors around the camera. */
const AHEAD = Array.from({ length: 8 }, (_, i) =>
  light(`ahead_${i}`, 'street_lamp', [i % 2 ? 4 : -4, 3.1, 25 + i * 5]),
);
const BEHIND = Array.from({ length: 8 }, (_, i) =>
  light(`behind_${i}`, 'street_lamp', [i % 2 ? 4 : -4, 3.1, -25 - i * 5]),
);
const NEON = Array.from({ length: 6 }, (_, i) => light(`neon_${i}`, 'neon', [9, 3.2, 20 + i * 6]));
const INTERIOR = Array.from({ length: 12 }, (_, i) =>
  light(`room_${i}`, 'interior', [12 + (i % 3) * 2, 2, i * 3 - 18]),
);

const index = () => {
  const lights = binWorldLights({
    defaultStage: 'night',
    timeStages: [],
    weatherPresets: [],
    nightLights: [...AHEAD, ...BEHIND, ...NEON],
    interiorLights: INTERIOR,
  });
  return lights;
};

const testForwardStreetLampsWin = (): void => {
  const at = new THREE.Vector3(0, 1.7, 0);
  const forward = new THREE.Vector3(0, 0, 1);
  const picked = selectNearbyLights(index(), at, forward, 16, 1).map((c) => c.source.data.id);
  for (const lamp of AHEAD)
    assert.ok(picked.includes(lamp.id), `${lamp.id} (25-60 m ahead) stays lit`);
  const rank = (id: string) => picked.indexOf(id);
  const worstAhead = Math.max(...AHEAD.map((l) => rank(l.id)));
  for (const id of picked.filter((p) => p.startsWith('behind_') || p.startsWith('room_'))) {
    assert.ok(rank(id) > rank('ahead_0'), `${id} ranks behind the nearest forward lamp`);
  }
  assert.ok(
    BEHIND.filter((l) => rank(l.id) >= 0 && rank(l.id) < worstAhead).length <= 2,
    'only the closest behind-camera lamps may outrank far forward ones',
  );
  // Turning around flips the ranking: the avenue behind becomes the one ahead.
  const back = selectNearbyLights(index(), at, new THREE.Vector3(0, 0, -1), 16, 1).map(
    (c) => c.source.data.id,
  );
  for (const lamp of BEHIND) assert.ok(back.includes(lamp.id), `${lamp.id} lit when looked at`);
  // Outdoor lamps sleep by day; interiors keep their slots.
  const noon = selectNearbyLights(index(), at, forward, 16, 0).map((c) => c.source.data.id);
  assert.ok(noon.length > 0 && noon.every((id) => id.startsWith('room_')));
  // Lights past the active range never take a slot, whatever their own radius.
  const far = binWorldLights({
    defaultStage: 'night',
    timeStages: [],
    weatherPresets: [],
    nightLights: [{ ...AHEAD[0]!, radius: 400, position: [0, 3, LIGHT_ACTIVE_RANGE_M + 1] }],
  });
  assert.equal(selectNearbyLights(far, at, forward, 16, 1).length, 0);
};

const visiblePoints = (root: THREE.Object3D) =>
  root
    .getObjectByName('ashfoxWorldLights')!
    .children.filter((c): c is THREE.PointLight => c instanceof THREE.PointLight && c.visible);

const testPoolsAndFade = (): void => {
  const many = Array.from({ length: 40 }, (_, i) =>
    light(`l_${i}`, 'street_lamp', [i % 2 ? 4 : -4, 3, 20 + i]),
  );
  const camera = new THREE.PerspectiveCamera();
  camera.lookAt(0, 0, 1);
  camera.updateMatrixWorld();
  const pool = (urban: boolean) => {
    const root = new THREE.Group();
    const lighting = createWorldLighting(root, {
      defaultStage: 'night',
      timeStages: [],
      weatherPresets: [],
      nightLights: many,
      ...(urban ? { atmosphereProfile: 'modern_urban' as const } : {}),
    });
    lighting.update(camera, 0.1);
    const lit = visiblePoints(root);
    lighting.dispose();
    return lit;
  };
  assert.equal(pool(false).length, 16, 'medieval default pool');
  const urban = pool(true);
  assert.equal(urban.length, 24, 'modern_urban default pool');
  // A lamp 50 m away lights at full power with its own falloff radius, not the camera range.
  const root = new THREE.Group();
  const lighting = createWorldLighting(root, {
    defaultStage: 'night',
    timeStages: [],
    weatherPresets: [],
    nightLights: [light('plaza', 'street_lamp', [0, 3.1, 50])],
  });
  lighting.update(camera, 0.1);
  const [plaza] = visiblePoints(root);
  assert.ok(plaza && plaza.intensity > 52, 'a 50 m plaza lamp burns at full outdoor gain');
  assert.ok(plaza.distance < 30, 'its falloff stays its own radius');
  const night = plaza.intensity;
  lighting.setStage('golden_hour');
  lighting.update(camera, 10);
  const dusk = visiblePoints(root)[0]!.intensity;
  assert.ok(dusk > night * 0.55 && dusk < night * 0.7, 'golden hour at 0.62');
  camera.position.set(0, 0, -30);
  camera.updateMatrixWorld();
  lighting.update(camera, 10);
  assert.ok(visiblePoints(root)[0]!.intensity < dusk * 0.5, 'fades over 62-84 m');
  lighting.dispose();
};

const testLampGlowBinding = (): void => {
  const glow = { night: 2.6, golden_hour: 1.35, dawn: 0.45, noon: 0.15 };
  const levels = ['night', 'golden_hour', 'dawn', 'noon'].map((s) => lampGlowLevel(glow, s));
  assert.deepEqual(levels, [2.6, 1.35, 0.45, 0.15]);
  assert.equal(lampGlowLevel(glow, 'storm'), 0.15, 'unknown stages read as noon');
  const root = new THREE.Group();
  const lighting = createWorldLighting(root, {
    defaultStage: 'noon',
    timeStages: [],
    weatherPresets: [],
    nightLights: [],
  });
  const material = new THREE.MeshStandardMaterial({ name: 'world_scatter_emissive' });
  material.userData.ashfoxLampGlow = glow;
  const plain = new THREE.MeshStandardMaterial({ name: 'world_scatter' });
  const lamp = new THREE.Mesh(new THREE.BufferGeometry(), [material, plain]);
  lighting.bindWindows(lamp);
  const [bound, untouched] = lamp.material as THREE.MeshStandardMaterial[];
  assert.notEqual(bound, material, 'the shared template is cloned');
  assert.equal(untouched, plain, 'materials without glow stay shared');
  const seen: number[] = [];
  for (const stage of ['night', 'golden_hour', 'dawn', 'noon']) {
    lighting.setStage(stage);
    seen.push(bound!.emissiveIntensity);
  }
  assert.deepEqual(seen, levels, 'emissiveIntensity tracks the stage');
  assert.equal(material.emissiveIntensity, 1, 'template intensity untouched');
  assert.equal(bound!.customProgramCacheKey(), 'ashfoxLampGlow', 'own shader variant');
  assert.match(String(bound!.onBeforeCompile), /totalEmissiveRadiance \*= vColor\.rgb/);
  lighting.unbindWindows(lamp);
  lighting.dispose();
};

testForwardStreetLampsWin();
testPoolsAndFade();
testLampGlowBinding();
console.log('lightpool: frustum/fixture-ranked light pool and lamp glow verified');
