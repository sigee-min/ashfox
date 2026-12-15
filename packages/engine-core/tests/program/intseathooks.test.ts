import assert from 'node:assert/strict';
import { furnitureFixture, compileFurnishedRoom } from '../support/camera';
import { parseStructureSource } from '../../src/index';
import { roomSeries } from '../support/roomseries';
const compileSeat = roomSeries();
const facings = ['north', 'east', 'south', 'west'] as const;
for (const [asset, count] of [
  ['oak_chair', 1],
  ['oak_bench', 2],
  ['parlor_sofa', 2],
  ['chapel_pew', 2],
] as const) {
  for (const [turn, facing] of facings.entries()) {
    const { room, mount } = furnitureFixture(asset, facing, 0, compileSeat);
    const hooks = room.playable_meta.hooks.filter((h) => h.kind === 'sit');
    assert.equal(hooks.length, count, asset);
    assert.equal(new Set(hooks.map((h) => h.position.join(','))).size, count);
    assert.equal(mount.facing, facing);
    const { from, to } = mount.colliders[0]!;
    for (const hook of hooks) {
      assert.equal(hook.prop_id, 'subject');
      assert.equal(hook.facing, facing);
      assert.equal(hook.position[1], 1.5);
      assert.ok(hook.position.every((v, i) => v >= from[i]! && v <= to[i]!));
    }
    const rotated = furnitureFixture(asset, 'north', turn * 90, compileSeat);
    const other = rotated.room.playable_meta.hooks.filter((h) => h.kind === 'sit');
    assert.deepEqual(
      other.map((h) => [h.position, h.facing]),
      hooks.map((h) => [h.position, h.facing]),
    );
  }
}
const source = (body: string) => `ashfox 1 structure dining {
 import "std/asset/furniture/tables" as tables;
 import "std/asset/furniture/seating" as seats;
 size=(16b,7b,16b); palette {oak=oak_planks;}
 floor f {at=0b;height=5b;room r {from=(1b,1b);size=(14b,14b);floor=oak;wall=oak;ceiling=oak;
 interior { ${body} }
 } }
}`;
for (const n of [0, 1, 4, 6, 7, 9])
  assert.throws(
    () => parseStructureSource(source(`dining_set meal {seats=${n};}`), 'dining.ashfox'),
    /dining_set/,
  );
for (const n of [1, 2, 4, 6]) {
  const seats = Array.from(
    { length: n },
    (_, i) =>
      `place seat_${i} {asset=seats.OakChair;at=(${4 + 2 * (i % 3)},1,${i < 3 ? 6 : 8});facing=${i < 3 ? 'south' : 'north'};}`,
  );
  const build = () =>
    compileFurnishedRoom(
      'dining',
      source(
        'place meal {asset=tables.SpruceDiningTable; at=(6,1,7); facing=north;}' + seats.join(' '),
      ),
    ).grid.interiors![0]!;
  const room = build();
  assert.deepEqual(room.custom_mounts, build().custom_mounts);
  const hooks = room.playable_meta.hooks.filter((h) => h.kind === 'sit');
  assert.equal(hooks.length, n);
  assert.equal(new Set(hooks.map((h) => h.position.join(','))).size, n);
  for (const h of hooks) {
    const i = Number(h.prop_id.slice(5));
    assert.equal(h.facing, i < 3 ? 'south' : 'north');
    assert.deepEqual(h.position, [4.5 + 2 * (i % 3), 1.5, i < 3 ? 6.5 : 8.5]);
  }
}
