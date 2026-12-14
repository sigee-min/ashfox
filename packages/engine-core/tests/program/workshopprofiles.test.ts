import { compileFurnishedRoom } from '../support/camera';
import assert from 'node:assert/strict';
import { evaluateStationAccess } from '../../src/compiler/structure/interior/facingAccess';
import { facingOccupancyFor, propCellRect } from '../../src/compiler/structure/interior/facingEnv';

const furniture = [
  ['Washstand', 12, 18, 'wash'],
  ['Loom', 11, 27, 'weave'],
  ['LinenGrainSacks', 7, 12, 'gather'],
  ['LinenBasket', 9, 12, 'wash'],
  ['SpiceShelf', 8, 7, 'cook'],
  ['QuenchTrough', 8, 11, 'quench'],
  ['PotRack', 9, 16, 'cook'],
  ['ToolRack', 9, 12, 'craft'],
  ['Woodpile', 9, 12, 'gather'],
  ['tables.Nightstand', 7, 13, 'store'],
  ['tables.CornerCounter', 7, 14, 'serve'],
  ['tables.LowTable', 6, 8, 'dine'],
  ['storage.BottleShelf', 13, 9, 'store'],
  ['storage.BarrelRack', 9, 20, 'store'],
  ['storage.DisplayCase', 7, 26, 'store'],
  ['HoloScreen', 9, 16, 'operate'],
  ['Anvil', 8, 15, 'forge'],
] as const;
const compile = (direction: 'north' | 'east', raised?: string) => {
  const placements = furniture.map(([name], index) => {
    const x = 4 + 5 * (index % 4),
      z = 4 + 5 * Math.floor(index / 4);
    const anchor =
      name === 'PotRack'
        ? ''
        : name === 'SpiceShelf' || name === 'ToolRack'
          ? 'against = wall;'
          : `at = (${x},${name === raised ? 3 : 1},${z}); facing = ${direction};`;
    return (
      'place item_' +
      index +
      ' { asset = ' +
      (name.includes('.') ? name : 'kit.' + name) +
      '; ' +
      anchor +
      ' }'
    );
  });
  return compileFurnishedRoom(
    'shop',
    `ashfox 1 structure shop {
 import "std/asset/furniture/storage" as storage;
 import "std/asset/furniture/tables" as tables;
 import "std/asset/furniture/workshop" as kit;
 size=(24b,8b,30b);
 palette { oak="minecraft:oak_planks"; }
 floor f { y=0b; height=6b;
 room r { from=(1b,1b); size=(22b,28b); floor=oak; wall=oak; ceiling=oak;
 interior { ${placements.join('\n')} }
 }
 }
}`,
  );
};
for (const name of ['Loom', 'QuenchTrough', 'tables.Nightstand', 'storage.DisplayCase']) {
  assert.throws(() => compile('north', name), /conflicts with real grid/, name);
}
for (const direction of ['north', 'east'] as const) {
  const product = compile(direction);
  const room = product.grid.interiors![0]!;
  assert.equal(room.custom_mounts.length, furniture.length);
  const props = room.input.props!;
  const occupancy = facingOccupancyFor(props);
  for (const [n, [name, parts, height, activity]] of furniture.entries()) {
    const item = props.find((p) => p.id === 'item_' + n)!;
    const mount = room.custom_mounts.find((m) => m.id === item.id)!;
    const model = product.customModels[mount.asset_alias]!;
    assert.ok(!('kind' in item));
    assert.equal(
      Object.values(model.scene.nodes).filter((node) => node.kind === 'cube').length,
      parts,
      name,
    );
    assert.equal(item.profile!.bounds.max[1] * 16, height, name);
    assert.ok(
      room.playable_meta.hooks.some(
        (h) => h.kind === 'station' && h.station_kind === activity && h.id.includes(item.id),
      ),
      name,
    );
    assert.equal(mount.colliders[0]!.to[1] - mount.colliders[0]!.from[1], height / 16, name);
    if (name.startsWith('storage.')) {
      const parts = Object.values(model.scene.nodes);
      const bounds = (part: string) => {
        const cube = parts.find((c) => c.name.split('/').at(-1) === part);
        assert.ok(cube?.kind === 'cube' && cube.bounds);
        return cube.bounds;
      };
      if (name === 'storage.BottleShelf') {
        assert.equal(bounds('lower_keg').to[1], bounds('shelf').from[1]);
        for (let i = 0; i < 3; i++) {
          assert.equal(bounds('bottle_' + i).from[1], bounds('bottle_shelf').to[1]);
          assert.equal(bounds('neck_' + i).from[1], bounds('bottle_' + i).to[1]);
        }
      }
      if (name === 'storage.BarrelRack') {
        for (const side of ['left', 'right'])
          assert.equal(bounds(side).from[1], bounds('shelf').to[1]);
      }
      if (name === 'storage.DisplayCase') {
        for (const side of ['west', 'east']) {
          assert.equal(bounds(side).from[2], bounds('plinth').from[2]);
          assert.equal(bounds(side).to[2], bounds('cap').to[2]);
          assert.equal(bounds(side).from[1], bounds('plinth').to[1]);
          assert.equal(bounds(side).to[1], bounds('cap').from[1]);
        }
      }
    }
    if (name === 'PotRack') {
      assert.equal(mount.mount_on, 'ceiling');
      const tops = Object.values(model.scene.nodes).flatMap((node) =>
        node.kind === 'cube' && node.bounds ? [node.bounds.to[1] + mount.at_16[1]] : [],
      );
      assert.equal(tops.filter((y) => y === room.input.bounds_to[1] * 16).length, 2);
      assert.equal(room.audit.metrics.floating_block_count, 0);
      continue;
    }
    if (name === 'SpiceShelf' || name === 'ToolRack') {
      assert.equal(mount.mount_on, 'wall');
      continue;
    }
    assert.equal(mount.facing, direction);
    const rect = propCellRect(item);
    for (const facing of ['north', 'east'] as const) {
      const result = evaluateStationAccess(item, rect, facing, occupancy, (x, z) =>
        facing === 'north' ? z === rect.z0 - 1 : x === rect.x1 + 1,
      );
      assert.equal(result.mode, 'front_open', name);
      assert.equal(
        evaluateStationAccess(item, rect, facing, occupancy, (x, z) =>
          facing === 'north' ? z !== rect.z0 - 1 : x !== rect.x1 + 1,
        ).accessible,
        false,
        name,
      );
    }
  }
}
