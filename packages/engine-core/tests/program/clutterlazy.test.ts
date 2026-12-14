import assert from 'node:assert/strict';
import { compileEntries } from '../support/camera';
import { loadStdLibsCached } from '../support/showcasecache';

const groups = [
  'RusticTable',
  'NordicTable',
  'JapaneseTable',
  'ModernTable',
  'ScifiTable',
  'GothicTable',
  'IndustrialTable',
  'DesertTable',
  'DiningTable',
  'KitchenPrep',
  'SmithyBench',
  'ShopCounter',
];
const assets = [
  'counter',
  'nightstand',
  'writing_desk',
  'cabinet',
  'fireplace',
  'console_terminal',
];
const cases = [
  ...groups.map((group) => ['spruce_dining_table', group] as const),
  ...assets.map(
    (asset, n) =>
      [
        asset,
        ['BarCounter', 'Nightstand', 'Desk', 'ShelfCabinet', 'Mantel', 'TechConsole'][n]!,
      ] as const,
  ),
];
const placements = cases
  .map(
    ([asset, group], n) =>
      'place anchor_' +
      n +
      ' { asset = ' +
      asset +
      '; group = sets.' +
      group +
      '; at = (' +
      (4 + (n % 5) * 5) +
      ', 1, ' +
      (4 + Math.floor(n / 5) * 5) +
      '); facing = north; }',
  )
  .join('\n');
const imports = [...assets, 'spruce_dining_table', 'decor', 'lighting']
  .map((asset) => 'import "std/asset/furniture/' + asset + '" as ' + asset + ';')
  .join('\n');
const build = (extra = '') =>
  compileEntries(
    [
      {
        name: 'kitchen',
        folder: 'structures',
        source: `ashfox 1 structure kitchen {
 ${imports}
 import "std/structure/arrangement/surfaces" as sets;
 size = (30b, 9b, 25b);
 palette { oak = "minecraft:oak_planks"; }
 floor ground { y = 0b; height = 7b;
 room workshop { from = (1b,1b); size = (28b,23b); floor = oak; wall = oak; ceiling = oak;
 interior {
 ${placements}
 place bare_desk { asset = spruce_dining_table; at = (24, 1, 19); facing = east; }
 ${extra}
 }
 }
 }
}`,
      },
    ],
    loadStdLibsCached(),
  );

const room = (extra = '') => {
  const output = build(extra);
  assert.ok(output.ok, output.ok ? '' : JSON.stringify(output.diagnostics));
  return output.products.find((p) => p.kind === 'structure')!.structure.grid.interiors![0]!;
};
const first = room();
assert.deepEqual(first.custom_mounts, room().custom_mounts);
assert.equal(first.custom_mounts.length, cases.length * 2 + 1);
assert.equal(first.audit.metrics.clutter_match_ratio, 1);
const byId = new Map(first.custom_mounts.map((m) => [m.id, m]));
for (const [index, [, group]] of cases.entries()) {
  const parent = 'anchor_' + index;
  const members = first.input.props!.filter((item) => item.scatter?.on === parent);
  assert.equal(members.length, 1, group);
  const item = members[0]!;
  assert.equal(item.profile?.mount, 'surface');
  assert.ok(
    item.query!.any!.some((tag) => item.profile!.tags.includes(tag)),
    group,
  );
  if (group === 'KitchenPrep')
    assert.ok(
      item.profile!.tags.some((tag) =>
        ['cutting_board', 'wooden_bowl', 'herb_jar', 'spice_jars', 'bread_loaf'].includes(tag),
      ),
    );
  const mount = byId.get(item.id)!;
  assert.equal(mount.asset_alias, item.asset_alias);
  assert.equal(mount.facing, byId.get(parent)!.facing);
  assert.equal(mount.mount_on, 'counter_top');
  assert.ok(mount.at_16[1] > 16);
}
const cups = (count: number) =>
  'scatter drinks { query = { all = [cup]; }; on = bare_desk; count = ' + count + '; }';
const full = room(cups(4));
const drinks = full.custom_mounts.filter((m) => m.id.startsWith('drinks:'));
assert.equal(drinks.length, 4);
const table = full.custom_mounts.find((m) => m.id === 'bare_desk')!.colliders![0]!;
const bodies = drinks.map((m) => m.colliders[0]!);
for (const [index, body] of bodies.entries()) {
  assert.equal(body.from[1], table.to[1]);
  for (const axis of [0, 2] as const) {
    assert.ok(body.from[axis] >= table.from[axis] && body.to[axis] <= table.to[axis]);
  }
  for (const other of bodies.slice(0, index))
    assert.ok(
      [0, 2].some(
        (axis) => body.to[axis]! <= other.from[axis]! || body.from[axis]! >= other.to[axis]!,
      ),
    );
}
const overflow = build(cups(96));
assert.ok(
  !overflow.ok && overflow.diagnostics.some((d) => d.code === 'structure.insufficient-support'),
  overflow.ok ? 'unexpected success' : JSON.stringify(overflow.diagnostics),
);
