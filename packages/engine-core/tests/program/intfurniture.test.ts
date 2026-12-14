import assert from 'node:assert/strict';
import { buildStructureGlbBytes } from '../../src';
import { buildStandaloneWorkspace } from '../../src/project/directory/slice';
import { compileDirectoryWorkspace } from '../support/camera';
import { loadStdLibsCached } from '../support/showcasecache';
import { parseGlb } from '../support/interiorglb';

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
const result = compileDirectoryWorkspace(
  config.configJson,
  [{ path, source }],
  loadStdLibsCached(),
);
assert.ok(result.ok, result.ok ? '' : JSON.stringify(result.diagnostics));
const hall = result.products.find((p) => p.kind === 'structure')!.structure;
const seats = hall.hooks!.anchors.filter((a) => a.schema === 'std.sit');
assert.equal(seats.length, 2);
assert.ok(seats.every((seat) => seat.props.prop_id === 'bench_1'));
const mounts = hall.grid.interiors![0]!.custom_mounts;
assert.equal(mounts.length, 10);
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
for (const m of mounts)
  assert.ok(
    doc.meshes.some((mesh) => mesh.name === m.asset_alias),
    m.id,
  );

const programsPath = 'assets/module/programs.ashfox';
const programs = buildStandaloneWorkspace({
  entries: [{ name: 'lodge', path }],
  filePaths: [path, programsPath],
});
const cryo = `ashfox 1 module programs {
 export design cryo_bay : room_program {
   tags = [laboratory];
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
const interior = bay.products.find((p) => p.kind === 'structure')!.structure.grid.interiors![0]!;
assert.equal(interior.custom_mounts.length, 2);
assert.equal(interior.input.room_palette?.wall, 'arch_plaster_clean');
assert.equal(interior.input.architecture.wainscot, 'none');
assert.equal(interior.audit.metrics.activity_completeness_ratio, 1);
assert.equal(interior.input.program?.slots[0]?.activity, 'hibernate');
assert.equal(hall.grid.interiors![0]!.input.program, undefined);
for (const [record, ref, code] of [
  [cryo.replace('plaster', 'unobtainium'), 'cryo_bay', 'structure.unknown-finish'],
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
