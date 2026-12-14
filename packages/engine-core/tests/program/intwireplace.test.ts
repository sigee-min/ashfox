import { compileFurnishedRoom } from '../support/camera';
import { fixtureProfile, testStructureCatalog } from '../support/look';
import assert from 'node:assert/strict';
import path from 'node:path';
import { compileTestModels } from '../support/propbundle';
import { StructureInputError, compileStructureUnits, parseStructureSource } from '../../src/index';

const rel = (owner: string, spec: string): string =>
  path.posix.normalize(path.posix.join(path.posix.dirname(owner), spec));

const compileOne = (
  f: string,
  s: string,
  models: Parameters<typeof compileStructureUnits>[3] = {},
) =>
  compileStructureUnits(
    {
      ...testStructureCatalog,
      profiles: new Map(
        Object.entries(models).map(([key, model]) => [key, fixtureProfile(key, model)]),
      ),
    },
    f,
    new Map([[f, parseStructureSource(s, f)]]),
    models,
    rel,
  );

const HOST_SRC = `ashfox 1
structure placed_host { import "std/asset/furniture/seating" as seats; import "std/asset/furniture/tables" as tables;
  import "std/asset/furniture/low_table" as low;
  size = (28b, 10b, 20b);
  palette { grass = "minecraft:grass_block"; stone = "minecraft:stone_bricks"; oak = "minecraft:oak_planks"; door = "minecraft:oak_door[facing=north,half=lower,hinge=left,open=false]"; }
  box { from = (0b, 0b, 0b); to = (27b, 0b, 19b); block = grass; }
  prefab wing { floor f { y = 0b; height = 7b;
    room r { from = (1b, 1b); size = (8b, 8b); kind = living; floor = oak; wall = stone; ceiling = oak; interior {
      dna { arch = rustic; organic = 0; }
      platform dais { from = (2, 2); size = (3, 2); height = 0.25b; } platform dais_def { height = 4u; }
      alcove alc_def { kind = display; } partition p_mid { style = screen; axis = x; } mezzanine loft { on = north; depth = 2; y_offset = 4; railing = timber; }
      place lt_def { asset = low; at = (2, 1, 2); facing = east; } place c_ctr {asset=seats.OakChair;}
      wall_line { on = south; place wl_t {asset=tables.SideTable;} place wl_c {asset=seats.OakChair;} } wall_line { on = [north, east]; place desk {asset=tables.SideTable;} story tavern_meal { on = desk; } }
      drapery chains { from = (32, 64, 32); to = (96, 80, 96); }
    } }
    facade r.south { door { at = center; width = 1b; height = 2b; block = door; } }
  } }
  place wing { at = (15b, 0b, 3b); rotate = 90; }
}`;

const YAW_COLLISION_SRC = `ashfox 1
structure yaw_col {
  import "./wall_lantern.ashfox" as lamp;
  size = (11b, 8b, 11b);
  palette {  oak = "minecraft:oak_planks"; door = "minecraft:oak_door[facing=north,half=lower,hinge=left,open=false]"; }
  floor f { y = 0b; height = 6b;
    room r { from = (0b, 0b); size = (11b, 11b); kind = living; floor = oak; wall = oak; ceiling = oak;
      interior {
        dna { arch = rustic; organic = 0; }
        place m_east { asset = lamp; at = (1, 1, 7); facing = east; }
      }
    }
    facade r.south { door { at = center; width = 1b; height = 2b; block = door; } }
  }
}`;

const testPlacedPrefabWing = (): void => {
  const placedRoom = compileFurnishedRoom('placed_host', HOST_SRC).grid.interiors![0]!;
  const placedDais = placedRoom.ir.boxes.find((b) => b.semantic_tag === 'volume_platform')!;
  const [rb0, rb1] = [placedRoom.input.bounds_from, placedRoom.input.bounds_to];
  assert.ok(placedDais.from_16[0] >= rb0[0] * 16 && placedDais.to_16[0] <= rb1[0] * 16);
  assert.ok(placedDais.from_16[2] >= rb0[2] * 16 && placedDais.to_16[2] <= rb1[2] * 16);
  const gp = (id: string) => placedRoom.input.props?.find((p) => p.id === id);
  const gv = (k: string, id?: string) =>
    placedRoom.input.volumes.find((v) => v.kind === k && (!id || v.id === id));
  const [loftV, daisV, midV, alcV] = [
    gv('mezzanine'),
    gv('platform', 'dais_def'),
    gv('partition'),
    gv('alcove'),
  ];
  const diagD = placedRoom.input.draperies?.[0];
  const [wlT, wlC, d0, d1] = [gp('wl_t'), gp('wl_c'), gp('desk@north_0'), gp('desk@east_1')];
  const [st0, st1] = placedRoom.playable_meta.hooks.filter(
    (h) => h.kind === 'station' && h.station_kind === 'tavern_meal',
  );
  assert.deepEqual(
    placedRoom.input.stories?.map((s) => s.on_target),
    ['desk@north_0', 'desk@east_1'],
  );
  assert.ok(
    d0 &&
      d1 &&
      st0 &&
      st1 &&
      st0.position[1] > 1.5 &&
      st1.position[1] > 1.5 &&
      (st0.position[0] !== st1.position[0] || st0.position[2] !== st1.position[2]),
  );
  assert.deepEqual(
    [
      gp('lt_def')?.at,
      gp('c_ctr')?.facing,
      loftV?.kind === 'mezzanine' ? loftV.on : undefined,
      daisV?.kind === 'platform' ? [daisV.on, daisV.size] : undefined,
      midV?.kind === 'partition' ? midV.at_pos : undefined,
      alcV?.kind === 'alcove' ? alcV.wall : undefined,
      diagD?.from_16,
      diagD?.to_16,
      wlT?.facing,
      wlC?.at[0] === wlT?.at[0],
      (wlC?.at[2] ?? 0) - (wlT?.at[2] ?? 0),
    ],
    [
      [12, 1, 5],
      'west',
      'east',
      ['east', [2, 3]],
      11,
      'east',
      [208, 64, 80],
      [144, 80, 144],
      'east',
      true,
      1,
    ],
  );
};

const testYawCollisionAndDrapery = (): void => {
  assert.throws(
    () => compileOne('yaw.ashfox', YAW_COLLISION_SRC),
    (e: unknown) =>
      e instanceof StructureInputError &&
      e.detail.code === 'structure.missing-model' &&
      e.message.includes('yaw.ashfox#lamp'),
  );
  const model = compileTestModels(['wall_lantern']).get('wall_lantern')!.model;
  const mounted = compileOne('yaw.ashfox', YAW_COLLISION_SRC, { 'yaw.ashfox#lamp': model });
  assert.equal(mounted.bakedMesh.instances.length, 1);
  // The lantern spans -2.5..3.5 units on local Z, half a unit off its pivot.
  assert.deepEqual(mounted.grid.interiors![0]!.custom_mounts[0]?.at_16, [24.5, 16, 120]);
  const source = YAW_COLLISION_SRC.replace(
    'import "./wall_lantern.ashfox" as lamp;',
    'import "std/asset/furniture/oak_chair" as chair; import "std/asset/furniture/side_table" as desk;',
  ).replace(
    'place m_east { asset = lamp; at = (1, 1, 7); facing = east; }',
    `
      place subject { asset=chair; at=(4,1,4); facing=north; rotation_deg=90; }
      place second { asset=chair; at=(6,1,3); facing=south; rotation_deg=90; }
      place cab_hit { asset=desk; at=(6,1,3); facing=south; }
      wall_line { on = [north, south]; place wl_c {asset=chair;} }
  `,
  );
  const yaw = compileFurnishedRoom('yaw_col', source);
  const yawRoom = yaw.grid.interiors![0]!;
  assert.equal(new Set(yawRoom.ir.boxes.map((b) => b.id)).size, yawRoom.ir.boxes.length);
  const instances = yaw.bakedMesh.instances;
  assert.equal(instances.length, 5);
  const key = yawRoom.custom_mounts.find((m) => m.id === 'subject')!.asset_alias;
  assert.equal(instances.filter((m) => m.assetKey === key).length, 4);
  assert.equal(new Set(instances.map((m) => m.assetKey)).size, 2);
  const seats = yawRoom.playable_meta.hooks.filter((h) => h.kind === 'sit');
  assert.equal(seats.length, 4);
  assert.equal(new Set(seats.map((h) => h.id)).size, 4);
  for (const [id, position, facing] of [
    ['subject', [4.5, 1.5, 4.5], 'east'],
    ['second', [6.5, 1.5, 3.5], 'west'],
  ] as const) {
    const hook = seats.find((h) => h.id === 'r:' + id + ':seat_0')!;
    assert.deepEqual([hook.position, hook.facing], [position, facing]);
    assert.deepEqual(yawRoom.custom_mounts.find((m) => m.id === id)!.at_16, [
      position[0] * 16,
      16,
      position[2] * 16,
    ]);
    assert.ok(
      !yawRoom.ir.clear_path_cells.some(
        ([x, , z]) => x === Math.floor(position[0]) && z === Math.floor(position[2]),
      ),
    );
  }
  const cab = yawRoom.playable_meta.hooks.find((h) => h.id === 'r:cab_hit:use_point')!;
  assert.notDeepEqual([Math.floor(cab.position[0]), Math.floor(cab.position[2])], [6, 3]);
  const badDrap =
    'ashfox 1 structure d { size = (9b, 6b, 9b); floor f { y = 0b; height = 5b; room r { from = (0b, 0b); size = (9b, 9b); kind = living; interior { drapery noren { split_panels = 1000000000; } } } } }';
  assert.throws(() => parseStructureSource(badDrap, 'd.ashfox'));
};

const testMultiRoomAndPrefabRotate = (): void => {
  const twoRoomSrc = `ashfox 1 structure mr { import "std/asset/furniture/side_table" as desk; import "std/asset/furniture/holo_screen" as screen; size = (17b, 7b, 9b); palette { oak = "minecraft:oak_planks"; door = "minecraft:oak_door[facing=north,half=lower,hinge=left,open=false]"; } floor f { y = 0b; height = 5b; room r1 { from = (1b, 1b); size = (7b, 7b); kind = living; floor = oak; wall = oak; ceiling = oak; interior { place scr { asset = screen; at = (4, 1, 4); facing = north; } } } room r2 { from = (9b, 1b); size = (7b, 7b); kind = living; floor = oak; wall = oak; ceiling = oak; interior { place scr { asset = screen; at = (12, 1, 4); facing = north; } place t1 { asset=desk; at = (10, 1, 2); } place t2 { asset=desk; at = (14, 1, 2); } story tavern_meal { on = t1; } story tavern_meal { on = t2; } drapery chains { from = (160, 64, 32); to = (192, 64, 32); } drapery chains { from = (208, 64, 32); to = (240, 64, 32); } } } facade r1.south { door { at = center; width = 1b; height = 2b; block = door; } } facade r2.south { door { at = center; width = 1b; height = 2b; block = door; } } } }`;
  const mr = compileFurnishedRoom('mr', twoRoomSrc);
  const mrLightIds = new Set(mr.playableMeta.lights.map((l) => l.id));
  const r2Boxes = mr.grid.interiors![1]!.ir.boxes;
  assert.equal(new Set(r2Boxes.map((b) => b.id)).size, r2Boxes.length);
  assert.equal(new Set(mr.grid.interiors![1]!.input.draperies!.map((d) => d.id)).size, 2);
  const mrToggles = mr.grid
    .interiors!.flatMap((i) => i.playable_meta.hooks)
    .filter((h) => h.kind === 'toggle_light')
    .map((h) => h.light_id);
  assert.ok(
    mrToggles.length >= 8 &&
      mrToggles.every((id) => mrLightIds.has(id)) &&
      new Set(mrToggles).size === mrToggles.length,
  );
  const stIntSrc = `ashfox 1 structure st_int { import "std/asset/furniture/oak_chair" as chair; size = (29b, 7b, 19b); palette { oak = "minecraft:oak_planks"; door = "minecraft:oak_door[facing=north,half=lower,hinge=left,open=false]"; } prefab wing { floor f { y = 0b; height = 5b; room r { from = (1b, 1b); size = (7b, 7b); kind = living; floor = oak; wall = oak; ceiling = oak; interior { place c1 { asset=chair; at = (3, 1, 3); facing = north; } } } facade r.south { door { at = center; width = 1b; height = 2b; block = door; } } } } prefab tr { floor f2 { y = 0b; height = 5b; room tr_r { from = (1b, 1b); size = (7b, 7b); kind = living; floor = oak; wall = oak; ceiling = oak; interior { place fc { asset=chair; at = (3.25, 1, 3.25); facing = north; } } } facade tr_r.south { door { at = center; width = 1b; height = 2b; block = door; } } } } place wing { at = (15b, 0b, 15b); rotate = 180; } place tr { at = (20b, 0b, 0b); } }`;
  const stRes = compileFurnishedRoom('st_int', stIntSrc);
  const stSit = stRes.playableMeta.interiors![0]!.hooks.find((h) => h.id === 'r:c1:seat_0')!;
  const c1Pivot = stRes.grid.interiors![0]!.custom_mounts.find((m) => m.id === 'c1')!.at_16;
  const fcAt = stRes.grid.interiors![1]!.input.props!.find((p) => p.id === 'fc')!.at;
  assert.deepEqual(
    [stSit.position, c1Pivot, stSit.kind === 'sit' ? stSit.facing : '', fcAt],
    // Cell (3,3) turns 180 degrees about (15,15). The chair anchor is 8u above its pivot.
    [[12.5, 1.5, 12.5], [200, 16, 200], 'south', [23.25, 1, 3.25]],
  );
};

testPlacedPrefabWing();
testYawCollisionAndDrapery();
testMultiRoomAndPrefabRotate();
console.log('ashfox interior wiring placement tests ok');
