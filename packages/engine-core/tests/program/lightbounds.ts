import assert from 'node:assert/strict';
import { mock } from 'node:test';
import { runInNewContext } from 'node:vm';
import * as THREE from 'three';
import {
  LIGHT_ACTIVE_RANGE_M,
  binWorldLights,
  createWorldLighting,
  selectNearbyLights,
  type AshfoxWorldNightLight,
} from '../../../library/sdk/three/adapters/v185';

const lamp = (x: number, z: number): AshfoxWorldNightLight => ({
  id: String(x) + ',' + String(z),
  position: [x, 0, z],
  fixture: 'interior',
  sourceKind: 'poi',
  intensity: 10,
  color: '#ffffff',
  radius: 100,
  shadow: true,
});
const state = {
  defaultStage: 'night',
  timeStages: [],
  weatherPresets: [],
  nightLights: [],
  interiorLights: [lamp(0, 0)],
} as const;
const index = binWorldLights(state);
const forward = new THREE.Vector3(0, 0, 1);

function extremePositions() {
  const root = new THREE.Group();
  const pool = createWorldLighting(root, state, { maxLights: 1, shadowLights: 1 });
  const camera = new THREE.PerspectiveCamera();
  const slot = root.children[0]!.children[0]!;
  assert.ok(slot instanceof THREE.PointLight);
  const probes = mock.method(index.bins, 'get');
  for (const axis of ['x', 'y', 'z'] as const) {
    for (const value of [1e20, -1e20, Number.MAX_VALUE, Infinity, -Infinity, NaN]) {
      camera.position.set(0, 0, 0);
      pool.update(camera, 0);
      assert.ok(slot.visible && slot.intensity > 0 && slot.castShadow);
      camera.position[axis] = value;
      assert.deepEqual(selectNearbyLights(index, camera.position, forward, 1, 1), []);
      pool.update(camera, 0);
      assert.equal(slot.visible, false);
      assert.equal(slot.intensity, 0);
      assert.equal(slot.castShadow, false);
    }
  }
  assert.equal(probes.mock.callCount(), 0, 'unsupported positions skip traversal');
  probes.mock.restore();
  pool.dispose();
}

// A synchronous non-advancing bin loop would block an event-loop timer.
runInNewContext('extremePositions()', { extremePositions }, { timeout: 2000 });

const reach = LIGHT_ACTIVE_RANGE_M;
for (const x of [-24, -12, 0, 12, 24]) {
  const at = new THREE.Vector3(x, 0, -x);
  const fixtures = [
    lamp(x - reach, -x),
    lamp(x + reach - 0.01, -x),
    lamp(x, -x - reach + 0.02),
    lamp(x, -x + reach),
    lamp(x + 1, -x),
  ];
  const lights = binWorldLights({ ...state, interiorLights: fixtures });
  // Equal fixture weights and full coverage reduce the ranking oracle to distance.
  const distance = (data: AshfoxWorldNightLight) =>
    at.distanceTo(new THREE.Vector3(...data.position));
  const expected = fixtures
    .filter((data) => distance(data) < reach)
    .sort((a, b) => distance(a) - distance(b));
  const picked = selectNearbyLights(lights, at, forward, fixtures.length, 1);
  assert.deepEqual(
    picked.map(({ source }) => source.data),
    expected,
  );
}
