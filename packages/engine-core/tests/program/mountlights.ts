import { testThemes } from '../support/look';
import assert from 'node:assert/strict';
import { mock } from 'node:test';
import * as THREE from 'three';
import {
  binWorldLights,
  selectNearbyLights,
  createWorldLighting,
  type AshfoxWorldNightLight,
} from '../../../library/sdk/three/adapters/v185';
import { mountLights, localFixtures } from '../../../render-core/src/mountedLights';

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

const sparse = (size: number) => {
  const root = new THREE.Group();
  const lighting = createWorldLighting(root, { ...state, interiorLights: [light('town/a/0', 2)] });
  const fixtures = localFixtures({
    zones: Array.from({ length: size }, (_, i) => ({ from: [4 * i, 0, 0], to: [4 * i + 1, 2, 1] })),
    lights: Array.from({ length: size }, (_, i) => ({
      ...light(String(i), 4 * i + 2),
      kind: 'lantern',
    })),
  });
  const contains = mock.method(THREE.Box3.prototype, 'containsPoint');
  const transform = mock.method(THREE.Vector3.prototype, 'applyMatrix4');
  const holder = new THREE.Group();
  try {
    const mount = (alias: string) =>
      mountLights(holder, { settlement: 'town', alias, theme: testThemes.rural }, fixtures, root);
    mount('a');
    assert.equal(transform.mock.callCount(), size - 1);
    mount('b');
    const checks = contains.mock.callCount();
    assert.ok(checks > 0);
    holder.rotation.y = Math.PI / 2;
    mount('c');
    assert.equal(contains.mock.callCount(), checks);
    assert.equal(transform.mock.callCount(), 3 * size - 1);
    return checks;
  } finally {
    contains.mock.restore();
    transform.mock.restore();
    lighting.dispose();
  }
};
const small = sparse(64),
  large = sparse(128);
assert.ok(large < 3 * small, `${small} to ${large} containment checks`);
console.log(`Mounted light containment checks: ${small} to ${large}`);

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
