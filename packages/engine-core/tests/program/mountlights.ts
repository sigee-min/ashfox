import assert from 'node:assert/strict';
import * as THREE from 'three';
import {
  binWorldLights,
  selectNearbyLights,
  createWorldLighting,
  type AshfoxWorldNightLight,
} from '../../../library/sdk/three/adapters/v185';

const light = (id: string, x: number): AshfoxWorldNightLight => ({
  id,
  position: [x, 1, 0],
  color: '#aaaaaa',
  sourceKind: 'building',
  fixture: 'interior',
  intensity: 4,
  radius: 10,
});
const state = {
  defaultStage: 'night',
  nightLights: [],
  timeStages: [],
  weatherPresets: [],
} as const;
const good = [light('a/b/first', 1), light('a/b/second', 2)];
const malformed = [
  ...[[0, 'bad', 0], [0, Infinity, 1], [NaN, 1, 1], [0, 1], [1, 1, 1, 1], Array(3)].map(
    (position) => ({ position }),
  ),
  ...['2', Infinity, NaN, 0, -1].flatMap((power) => [{ intensity: power }, { radius: power }]),
  { flicker: NaN },
].map((fields) => ({ ...good[0], ...fields }) as AshfoxWorldNightLight);
for (const key of ['nightLights', 'interiorLights', 'subterraneanLights', 'late']) {
  const mixed = [...malformed, ...good];
  const index = binWorldLights(key === 'late' ? state : { ...state, [key]: mixed });
  if (key === 'late') index.addInteriorLights(mixed);
  index.addInteriorLights([light('a/b/duplicate', 1)]);
  const picks = selectNearbyLights(index, new THREE.Vector3(), new THREE.Vector3(1, 0, 0), 32, 1);
  assert.deepEqual(
    picks.map((p) => p.source.data),
    good,
    key,
  );
  assert.ok(picks.every((p) => Number.isFinite(p.score)));
}

const live = binWorldLights({ ...state, interiorLights: [good[1]!] });
const picks = () => selectNearbyLights(live, new THREE.Vector3(), new THREE.Vector3(1, 0, 0), 4, 1);
const before = picks();
const prefix = good[0]!;
const unknown = { ...prefix, fixture: 'unregistered' };
assert.throws(() => live.addInteriorLights([prefix, unknown].values()), /unknown "fixture"/);
assert.equal(live.hasBuildingLight(prefix.id), false);
assert.deepEqual(picks(), before);
live.addInteriorLights([prefix].values());
assert.equal(live.hasBuildingLight(prefix.id), true);
assert.deepEqual(
  picks().map(({ source }) => source.data),
  good,
);

const root = new THREE.Group();
const lighting = createWorldLighting(root, { ...state, interiorLights: good });
assert.equal(lighting.hasBuildingLight('a/b/first'), true);
assert.equal(lighting.hasBuildingLight('a/b/second'), true);
lighting.dispose();
