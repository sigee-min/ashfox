import assert from 'node:assert/strict';
import * as regional from '../../src/compiler/world/regional';
import { inputOf, tilesOf } from '../support/regionalplan';

// The factor on ground plants thins them and nothing else; unstated is 1.
const lamps = 'populate lamps { along = main; use = k.post; spacing = 10b; }';
const planted = (floraDensity?: number) => {
  const result = regional.planRegionalWorld({ ...inputOf(1, lamps), floraDensity });
  assert.ok(result.ok);
  return count(tilesOf(result.plan));
};
const count = (tiles: regional.RegionalTile[]) => {
  const plants = tiles.flatMap((tile) => tile.decorations.flatMap((group) => [...group.cells]));
  return { tiles, plants: plants.length, objects: tiles.flatMap((tile) => tile.objects) };
};
const [usual, none, half] = [planted(), planted(0), planted(0.5)];
assert.ok(usual.objects.length > 0);
assert.deepEqual(planted(1).tiles, usual.tiles);
assert.equal(planted(2).plants, usual.plants, 'a chance is at most 1');
assert.ok(none.plants === 0 && half.plants > 0 && half.plants < usual.plants);
assert.deepEqual(none.objects, usual.objects);
