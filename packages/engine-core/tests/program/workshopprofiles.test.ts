import assert from 'node:assert/strict';
import { compileEntries } from '../support/camera';
import { loadStdLibsCached } from '../support/showcasecache';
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
    return 'place item_' + index + ' { asset = kit.' + name + '; ' + anchor + ' }';
  });
  const result = compileEntries(
    [
      {
        name: 'shop',
        folder: 'structures',
        source: `ashfox 1 structure shop {
 import "std/asset/furniture/workshop" as kit;
 size=(24b,8b,18b);
 palette { oak="minecraft:oak_planks"; }
 floor f { y=0b; height=6b;
 room r { from=(1b,1b); size=(22b,16b); floor=oak; wall=oak; ceiling=oak;
 interior { ${placements.join('\n')} }
 }
 }
}`,
      },
    ],
    loadStdLibsCached(),
  );
  assert.ok(result.ok, result.ok ? '' : JSON.stringify(result.diagnostics));
  return result.products.find((p) => p.kind === 'structure')!.structure;
};
for (const name of ['Loom', 'QuenchTrough']) {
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
