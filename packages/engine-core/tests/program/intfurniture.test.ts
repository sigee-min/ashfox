import assert from 'node:assert/strict';
import { buildStructureGlbBytes } from '../../src';
import { buildStandaloneWorkspace } from '../../src/project/directory/slice';
import { compileDirectoryWorkspace } from '../support/camera';
import { loadStdLibsCached } from '../support/showcasecache';
import { parseGlb, meshVertCount } from '../support/interiorglb';

const path = 'assets/structures/lodge.ashfox';
const config = buildStandaloneWorkspace({
  entries: [{ name: 'lodge', path }],
  filePaths: [path],
});
const source = `ashfox 1 structure lodge {
  import "std/asset/furniture/seating" as seating;
  import "std/asset/furniture/tables" as tables;
  import "std/asset/furniture/beds" as beds;
  import "std/asset/furniture/storage" as storage;
  import "std/asset/furniture/decor" as decor;
  import "std/asset/furniture/lighting" as lighting;
  import "std/asset/furniture/workshop" as workshop;
  import "std/asset/furniture/hearths" as hearths;
  size = (20b, 8b, 20b);
  palette { oak = "minecraft:oak_planks"; }
  floor ground { y = 0b; height = 6b;
    room hall { from = (1b, 1b); size = (18b, 18b); kind = hall; floor = oak; wall = oak; ceiling = oak;
      interior {
        dna { arch = rustic; organic = 0; }
        architecture { floor_pattern = plank; baseboard = none; wainscot = none; ceiling = flat; }
        place writing { asset = tables.WritingDesk; at = (5, 1, 14); facing = north; }
        place bed_1 { asset = beds.SingleBed; at = (3, 1, 9); facing = north; }
        place crate_1 { asset = storage.SpruceCrate; at = (9, 1, 3); facing = north; }
        place table_1 { asset = tables.SpruceDiningTable; at = (8, 1, 8); facing = east; }
        place bench_1 { asset = seating.OakBench; at = (3, 1, 3); facing = south; }
        place lamp { asset = lighting.FloorLamp; at = (12, 1, 8); }
        place anvil { asset = workshop.Anvil; at = (13, 1, 5); }
        place oven { asset = hearths.Oven; against = wall; }
        scatter cups { query = { all = [cup]; }; on = table_1; count = 3; }
      }
    }
  }
}`;
// Resolve the shared furniture modules once for all variants in this workspace.
const arranged = (tableName: string, groupName: string) =>
  source
    .replace(
      '  size = (20b',
      '  import "std/structure/arrangement/groups" as groups;\n  size = (20b',
    )
    .replace(
      'asset = tables.SpruceDiningTable;',
      `asset = tables.${tableName}; group = groups.${groupName};`,
    )
    .replace(/scatter cups [^}]+};[^}]+}/, '');
const variants = {
  lodge: source,
  tea: arranged('LowTable', 'TeaCeremony'),
  dining: arranged('SpruceDiningTable', 'DiningSet'),
  pendant: source.replace('lighting.FloorLamp; at = (12, 1, 8);', 'lighting.Pendant;'),
};
const fileOf = (name: string) => 'assets/structures/' + name + '.ashfox';
const entries = Object.keys(variants).map((name) => ({ name, path: fileOf(name) }));
const workspace = buildStandaloneWorkspace({ entries, filePaths: entries.map((e) => e.path) });
const files = Object.entries(variants).map(([name, text]) => ({
  path: fileOf(name),
  source: text.replace('structure lodge', 'structure ' + name),
}));
const result = compileDirectoryWorkspace(workspace.configJson, files, loadStdLibsCached());
assert.ok(result.ok, result.ok ? '' : JSON.stringify(result.diagnostics));
const lodge = (id: keyof typeof variants) => {
  const product = result.products.find((p) => p.sourcePath === fileOf(id));
  assert.ok(product?.kind === 'structure', id);
  return product.structure;
};
const hall = lodge('lodge');
const lamp = hall.playableMeta.lights.find((light) => light.id === 'hall:lamp:glow');
assert.ok(lamp);
assert.equal(lamp.kind, 'lantern');
assert.equal(lamp.intensity, 34);
assert.equal(lamp.radius, 11);
const seats = hall.hooks!.anchors.filter((a) => a.schema === 'std.sit');
assert.equal(seats.length, 2);
assert.ok(seats.every((seat) => seat.props.prop_id === 'bench_1'));
const mounts = hall.grid.interiors![0]!.custom_mounts;
assert.equal(mounts.length, 11);
const drawer = hall.grid.interiors![0]!.playable_meta.hooks.find(
  (h) => h.id === 'hall:writing:drawer_pull',
);
assert.ok(drawer?.kind === 'slide');
assert.equal(drawer.target_id, 'hall:writing:drawer');
assert.equal(drawer.travel, 0.5);
assert.deepEqual(drawer.position, [6.5, 1 + 9.5 / 16, 14 + 1 / 16]);
const cups = mounts.filter((m) => m.id.startsWith('cups:'));
assert.equal(cups.length, 3);
assert.equal(new Set(cups.map((m) => m.at_16.join(','))).size, 3);
const table = mounts.find((m) => m.id === 'table_1')!;
assert.ok(cups.every((m) => m.colliders![0]!.from[1] === table.colliders![0]!.to[1]));
const doc = parseGlb(buildStructureGlbBytes(hall));
const key = cups[0]!.asset_alias;
const group = doc.nodes.find((node) => node.name === 'props_' + key);
assert.ok(group?.extensions?.EXT_mesh_gpu_instancing);
assert.equal(doc.meshes.filter((mesh) => mesh.name === key).length, 1);
// A mixed workspace must retain each compiled placement. Only the GLB batches
// static singletons. Removing any one must shrink the prop mesh alone.
const vertexCount = (glb: typeof doc, name: string) => {
  const node = glb.nodes.find((n) => n.name === name);
  assert.ok(node && node.mesh !== undefined, name);
  return meshVertCount(glb, node.mesh);
};
const furniture = 'lodge_furniture_mesh';
const total = vertexCount(doc, furniture);
assert.equal(doc.meshes.find((m) => m.name === 'lodge_furniture_voxels')?.primitives.length, 1);
for (const m of mounts) {
  const instances = hall.bakedMesh.instances.filter((i) => i.assetKey === m.asset_alias);
  assert.equal(instances.length, m.asset_alias === key ? cups.length : 1);
  if (m.asset_alias === key) continue;
  assert.ok(!doc.meshes.some((mesh) => mesh.name === m.asset_alias));
  const without = parseGlb(
    buildStructureGlbBytes(
      {
        ...hall,
        bakedMesh: {
          ...hall.bakedMesh,
          instances: hall.bakedMesh.instances.filter((i) => i.assetKey !== m.asset_alias),
        },
      },
      { includeLods: false },
    ),
  );
  assert.ok(vertexCount(without, furniture) < total, m.id);
  for (const id of ['lodge_mesh', 'lodge_interior_mesh'])
    assert.equal(vertexCount(without, id), vertexCount(doc, id));
}

const programsPath = 'assets/module/programs.ashfox';
const programs = buildStandaloneWorkspace({
  entries: [{ name: 'lodge', path }],
  filePaths: [path, programsPath],
});
const cryo = `ashfox 1 module programs {
 export design cryo_bay : room_program {
   tags = [laboratory]; light = {level = 120; warmth = 0.7;};
   finish = { floor = plank; wall = plaster; wainscot = false; };
   slots = [
    {activity = hibernate; query = {all = [single_bed];}; required = true; count = (2,2);},
    {activity = monitor; query = {all = [instrument];};}
   ];
 }
}`;
const programmed = (record: string, ref = 'cryo_bay') =>
  compileDirectoryWorkspace(
    programs.configJson,
    [
      { path: programsPath, source: record },
      {
        path,
        source: `ashfox 1 structure lodge {
   import "../module/programs.ashfox" as rooms;
   import "std/asset/furniture/beds" as beds;
   size = (20b,8b,20b);
   palette { oak = "minecraft:oak_planks"; }
   floor ground { y = 0b; height = 6b;
     room hall { from = (1b,1b); size = (18b,18b); floor = oak; wall = oak; ceiling = oak; program = rooms.${ref}; }
   }
 }`,
      },
    ],
    loadStdLibsCached(),
  );
const bay = programmed(cryo);
assert.ok(bay.ok, bay.ok ? '' : JSON.stringify(bay.diagnostics));
const bayLights = bay.products
  .find((p) => p.kind === 'structure')!
  .structure.playableMeta.lights.filter((l) => l.id.startsWith('hall:'));
assert.ok(bayLights.length > 0);
assert.ok(Math.abs(bayLights.reduce((total, l) => total + l.intensity, 0) - 120) < 1e-8);
const interior = bay.products.find((p) => p.kind === 'structure')!.structure.grid.interiors![0]!;
const unlit = programmed(cryo.replace('level = 120; warmth = 0.7;', 'level = 0; warmth = 0;'));
assert.ok(unlit.ok, unlit.ok ? '' : JSON.stringify(unlit.diagnostics));
const neutral = unlit.products
  .find((p) => p.kind === 'structure')!
  .structure.playableMeta.lights.filter((l) => l.id.startsWith('hall:'));
assert.deepEqual(
  neutral.map((l) => l.id),
  bayLights.map((l) => l.id),
);
assert.ok(neutral.every((l) => l.intensity === 0));
for (const [index, light] of neutral.entries()) {
  const warmed = bayLights[index]!;
  assert.equal(warmed.color.slice(0, 3), light.color.slice(0, 3));
  assert.ok(parseInt(warmed.color.slice(5), 16) < parseInt(light.color.slice(5), 16));
}
for (const [initial, invalid] of [
  ['120;', '-1'],
  ['0.7;', '1.01'],
] as const) {
  const result = programmed(cryo.replace(initial, invalid + ';'));
  assert.ok(
    !result.ok &&
      result.diagnostics.some((d) => d.code === 'structure.syntax' && d.message.includes(invalid)),
    result.ok ? 'unexpected success' : JSON.stringify(result.diagnostics),
  );
}
const decorated = cryo
  .replace(
    ' export design cryo_bay',
    `
 export design insulated : opening_style { sill_detail = false; plinth_trim = true; }
 export design rails : wall_decor { hanging_rail = true; }
 export design cryo_bay`,
  )
  .replace('wainscot = false;', 'wainscot = false; opening_style = insulated; wall_decor = rails;');
const decoratedRoom = programmed(decorated);
assert.ok(decoratedRoom.ok, decoratedRoom.ok ? '' : JSON.stringify(decoratedRoom.diagnostics));
const finished = decoratedRoom.products.find((p) => p.kind === 'structure')!.structure.grid
  .interiors![0]!;
assert.ok(finished.ir.boxes.some((box) => box.id.startsWith('wkr_')));
assert.ok(!interior.ir.boxes.some((box) => box.id.startsWith('wkr_')));
assert.deepEqual(finished.input.program?.finish, {
  floor: 'plank',
  wall: 'plaster',
  wainscot: false,
  sill_detail: false,
  plinth_trim: true,
  hanging_rail: true,
});
assert.equal(interior.custom_mounts.length, 2);
assert.equal(interior.input.room_palette?.wall, 'arch_plaster_clean');
assert.equal(interior.input.architecture.wainscot, 'none');
assert.equal(interior.audit.metrics.activity_completeness_ratio, 1);
assert.equal(interior.input.program?.slots[0]?.activity, 'hibernate');
assert.equal(hall.grid.interiors![0]!.input.program, undefined);
for (const [record, ref, code] of [
  [cryo.replace('plaster', 'unobtainium'), 'cryo_bay', 'structure.unknown-finish'],
  [decorated.replace('= insulated;', '= rails;'), 'cryo_bay', 'structure.unknown-finish'],
  [decorated.replace('= rails;', '= missing;'), 'cryo_bay', 'structure.unknown-finish'],
  [cryo, 'Unknown', 'structure.unknown-program'],
  [cryo.replace('single_bed', 'cryopod'), 'cryo_bay', 'asset.no-match'],
  [cryo.replace('(2,2)', '(3,1)'), 'cryo_bay', 'structure.slot-count'],
] as const) {
  const invalid = programmed(record, ref);
  assert.ok(
    !invalid.ok && invalid.diagnostics.some((d) => d.code === code),
    invalid.ok ? 'unexpected success' : JSON.stringify(invalid.diagnostics),
  );
}

const paired = cryo
  .replace(
    ' export design cryo_bay',
    `
 export design companions : arrangement {
   anchor = {query = {all = [bed];};};
   items = [{query = {all = [single_bed];}; at = beside; count = (1,1); facing = parallel;}];
 }
 export design cryo_bay`,
  )
  .replace('count = (2,2);', 'count = (1,1); group = companions;');
const pairedRoom = (record = paired) => {
  const output = programmed(record);
  assert.ok(output.ok, output.ok ? '' : JSON.stringify(output.diagnostics));
  return output.products.find((p) => p.kind === 'structure')!.structure.grid.interiors![0]!;
};
const pair = pairedRoom();
assert.deepEqual(pair.custom_mounts, pairedRoom().custom_mounts);
assert.equal(pair.custom_mounts.length, 2);
const stacked = pairedRoom(paired.replace('at = beside', 'at = above'));
const [base, upper] = stacked.custom_mounts;
assert.equal(upper!.at_16[1], base!.at_16[1] + 14);
assert.equal(upper!.colliders![0]!.from[1], base!.colliders![0]!.to[1]);

const suspended = (anchor: string, relation: string) =>
  compileDirectoryWorkspace(
    programs.configJson,
    [
      {
        path: programsPath,
        source: `ashfox 1 module programs {
 export design stack : arrangement {
 anchor = {query = {all = [${anchor}];};};
 items = [{query = {all = [${anchor === 'pendant' ? 'crate' : 'pendant'}];}; at = ${relation};}];
 }
 }`,
      },
      {
        path,
        source: `ashfox 1 structure lodge {
 import "../module/programs.ashfox" as rooms;
 import "std/asset/furniture/pendant" as pendant;
 import "std/asset/furniture/spruce_crate" as crate;
 size = (12b,8b,12b);
 palette { oak = "minecraft:oak_planks"; }
 floor ground { y = 0b; height = 6b;
 room hall { from = (1b,1b); size = (10b,10b); floor = oak; wall = oak; ceiling = oak;
 interior { place focal { asset = ${anchor}; group = rooms.stack; } }
 }
 }
 }`,
      },
    ],
    loadStdLibsCached(),
  );
for (const [anchor, relation] of [
  ['pendant', 'under'],
  ['crate', 'above'],
] as const) {
  const result = suspended(anchor, relation);
  assert.ok(result.ok, result.ok ? '' : JSON.stringify(result.diagnostics));
  const room = result.products.find((p) => p.kind === 'structure')!.structure.grid.interiors![0]!;
  const [top, bottom] = [...room.custom_mounts].sort((a, b) => b.at_16[1] - a.at_16[1]);
  assert.equal(top!.mount_on, 'ceiling');
  assert.equal(top!.at_16[1], room.input.bounds_to[1] * 16 - 18);
  assert.equal(bottom!.at_16[1], relation === 'under' ? top!.at_16[1] - 12 : 16);
  assert.deepEqual([bottom!.at_16[0], bottom!.at_16[2]], [top!.at_16[0], top!.at_16[2]]);
}
for (const outside of [
  programmed(paired.replace('at = beside', 'at = under')),
  suspended('pendant', 'above'),
]) {
  assert.ok(
    !outside.ok && outside.diagnostics.some((d) => d.code === 'structure.interior-prop-unplaced'),
  );
}
const [first, second] = pair.custom_mounts;
assert.equal(first!.facing, second!.facing);
assert.equal(first!.at_16[2], second!.at_16[2]);
assert.ok(second!.at_16[0] > first!.at_16[0]);
for (const [bad, code] of [
  [paired.replace('group = companions', 'group = absent'), 'structure.unknown-arrangement'],
  [paired.replace('all = [bed]', 'all = [stool]'), 'structure.invalid-anchor'],
  [paired.replace('count = (1,1)', 'count = (97,97)'), 'source.budget'],
] as const) {
  const output = programmed(bad);
  assert.ok(
    !output.ok && output.diagnostics.some((d) => d.code === code),
    output.ok ? 'unexpected success' : JSON.stringify(output.diagnostics),
  );
}

const tea = lodge('tea').grid.interiors![0]!.custom_mounts;
const cushions = tea.filter((m) => m.id.startsWith('table_1:0:'));
assert.equal(cushions.length, 2);
const center = tea.find((m) => m.id === 'table_1')!.at_16;
const [north, south] = cushions.slice().sort((a, b) => a.at_16[2] - b.at_16[2]);
assert.ok(north!.at_16[2] < center[2] && south!.at_16[2] > center[2]);
assert.equal(north!.facing, 'south');
assert.equal(south!.facing, 'north');
const top = tea.find((m) => m.id === 'table_1')!.colliders![0]!.to[1];
const vessels = tea.filter((m) => /^table_1:[12]:/.test(m.id));
assert.equal(vessels.length, 2);
assert.notDeepEqual(vessels[0]!.at_16, vessels[1]!.at_16);
assert.ok(vessels.every((m) => m.colliders![0]!.from[1] === top));
const diningHall = lodge('dining').grid.interiors![0]!;
const chairs = diningHall.custom_mounts.filter((m) => m.id.startsWith('table_1:0:'));
assert.ok(chairs.length >= 2 && chairs.length <= 4);
assert.deepEqual(
  chairs.slice(0, 2).map((m) => m.facing),
  ['west', 'east'],
);
assert.ok(diningHall.custom_mounts.some((m) => m.id.startsWith('table_1:1:')));

const hanging = lodge('pendant').playableMeta.lights.find((l) => l.id === 'hall:lamp:glow');
assert.equal(hanging?.intensity, 34);
assert.equal(hanging.radius, 11);
assert.equal(hanging.kind, 'lantern');

// Small prefabs exercise wall mounting, grouped access and measured profiles
// in the narrowest standard rooms, with a nonzero placement frame.
for (const [prefab, counts] of Object.entries({
  NarrowCottage: [6],
  LoftCottage: [6, 4],
  BrickRowHouse: [6, 4],
  SlateRowHouse: [5, 4],
  ArtisanShop: [7, 4],
  Homestead: [6],
})) {
  const result = compileDirectoryWorkspace(
    config.configJson,
    [
      {
        path,
        source: `ashfox 1 structure lodge {
    import "std/structure/arch/village" as kit;
    size=(20b,24b,20b); seed=13; density=1;
    place kit.${prefab} { at=(3b,0b,3b); rotate=0; }
  }`,
      },
    ],
    loadStdLibsCached(),
  );
  assert.ok(result.ok, result.ok ? '' : JSON.stringify(result.diagnostics));
  const rooms = result.products.find((p) => p.kind === 'structure')!.structure.grid.interiors!;
  assert.deepEqual(
    rooms.map((r) => r.custom_mounts.length),
    counts,
    prefab,
  );
  for (const room of rooms) {
    assert.deepEqual(
      room.audit.hard_gates.filter((g) => !g.passed),
      [],
      prefab,
    );
  }
}

// The two bench cells (3,4) and (4,4) turn into (11,26) and (10,26).
// Their shared center must survive late resolution of the model footprint.
const turned = compileDirectoryWorkspace(
  config.configJson,
  [
    {
      path,
      source: `ashfox 1 structure lodge {
 import "std/asset/furniture/oak_bench" as bench;
 size = (32b,8b,32b);
 palette { oak = "minecraft:oak_planks"; }
 prefab wing {
  floor g { y = 0b; height = 6b;
    room hall { from = (1b,1b); size = (11b,11b); floor = oak; wall = oak; ceiling = oak;
      interior {
        place seat { asset = bench; at = (3,1,4); facing = north; }
      }
    }
  }
 }
 place wing { at = (14b,0b,30b); rotate = 180; }
}`,
    },
  ],
  loadStdLibsCached(),
);
assert.ok(turned.ok, turned.ok ? '' : JSON.stringify(turned.diagnostics));
const wing = turned.products.find((p) => p.kind === 'structure')!.structure.grid.interiors![0]!;
assert.deepEqual(wing.custom_mounts[0]!.at_16, [11 * 16, 16, 26.5 * 16]);
assert.equal(wing.custom_mounts[0]!.facing, 'south');
