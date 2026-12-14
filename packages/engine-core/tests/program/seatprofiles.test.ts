import assert from 'node:assert/strict';
import { compileEntries } from '../support/camera';
import { loadStdLibsCached } from '../support/showcasecache';

const seats = [
  ['TapStool', 10, 7, 'seat'],
  ['DeskChair', 9, 17, 'pad'],
  ['FloorCushion', 3, 3, 'pad'],
] as const;
for (const direction of ['north', 'east', 'south', 'west']) {
  const placements = seats.map(
    ([name], n) =>
      `place chair_${n} { asset = seats.${name}; at = (${4 + 5 * n},1,5); facing = ${direction}; }`,
  );
  const result = compileEntries(
    [
      {
        name: 'seats',
        folder: 'structures',
        source: `ashfox 1 structure seats {
 import "std/asset/furniture/seating" as seats;
 size=(19b,8b,12b); palette { oak="minecraft:oak_planks"; }
 floor f { y=0b; height=6b;
 room r { from=(1b,1b); size=(17b,10b); floor=oak; wall=oak; ceiling=oak;
 interior { ${placements.join('\n')} }
 }
 }
}`,
      },
    ],
    loadStdLibsCached(),
  );
  assert.ok(result.ok, result.ok ? '' : JSON.stringify(result.diagnostics));
  const product = result.products.find((p) => p.kind === 'structure')!.structure;
  const room = product.grid.interiors![0]!;
  for (const [index, [name, height, count, part]] of seats.entries()) {
    const id = 'chair_' + index;
    const mount = room.custom_mounts.find((m) => m.id === id)!;
    const cubes = Object.values(product.customModels[mount.asset_alias]!.scene.nodes).filter(
      (n) => n.kind === 'cube',
    );
    assert.equal(cubes.length, count, name);
    const seat = cubes.find((c) => c.name.endsWith(part));
    assert.ok(seat?.bounds, JSON.stringify(cubes.map((c) => c.name)));
    assert.equal(seat.bounds.to[1], height);
    for (const axis of [0, 2] as const)
      assert.equal(seat.bounds.from[axis] + seat.bounds.to[axis], 0);
    if (name === 'DeskChair') {
      assert.equal(cubes.filter((c) => c.name.includes('caster_')).length, 4);
      assert.ok(cubes.some((c) => c.name.includes('spine')));
    }
    const hook = room.playable_meta.hooks.find((h) => h.kind === 'sit' && h.prop_id === id);
    assert.ok(hook?.kind === 'sit');
    assert.equal(hook.facing, direction);
    const [x, y, z] = mount.at_16;
    assert.deepEqual(hook.position, [x / 16, (y + height) / 16, z / 16]);
  }
}
