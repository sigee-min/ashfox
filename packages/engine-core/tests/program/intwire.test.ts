import assert from 'node:assert/strict';
import { exportStructureNbt } from '../../src/export/minecraft/nbt';
import {
  StructureInputError,
  compileStructureUnits,
  decodeStructureNbt,
  exportStructureGltfResolved,
  parseStructureSource,
} from '../../src/index';
import { literal } from '../support/blocks';
import { compileFurnishedRoom } from '../support/camera';
import { fixtureProfile, testStructureCatalog } from '../support/look';
import { registerTest } from '../support/pending';
import { compileTestModels } from '../support/propbundle';
import { testStructureSource } from '../support/structuresource';
import { compileStruct, resolveRel } from './structfixture';

const validator = require('gltf-validator');
const compileWithModels = (
  f: string,
  s: string,
  models: Parameters<typeof compileStructureUnits>[3] = {},
) =>
  compileStructureUnits(
    {
      ...testStructureCatalog,
      profiles: new Map(Object.entries(models).map(([k, m]) => [k, fixtureProfile(k, m)])),
    },
    f,
    new Map([[f, parseStructureSource(s, f)]]),
    models,
    resolveRel,
  );

const INTERIOR_TEST_SRC = `ashfox 1
structure test_hall { import "std/asset/furniture/seating" as seats; import "std/asset/furniture/tables" as tables; import "std/asset/furniture/storage" as storage;
  density = 2; seed = 777; size = (15b, 14b, 15b);
  palette { stone = stone_bricks; oak = oak_planks; plaster = white_terracotta; log = dark_oak_log(axis = y); beam = dark_oak_log(axis = x); spruce = spruce_planks; stair = dark_oak_stairs; ridge = dark_oak_slab(type = bottom); door = dark_oak_door(facing = north, half = lower, hinge = left, open = false); glass = glass_pane; sill = spruce_slab(type = top); }
  floor main {
    at = 0b; height = 7b;
    room hall { from = (1b, 1b); size = (13b, 11b); kind = tavern; plinth = stone; floor = oak; wall = plaster; frame = log; ceiling = spruce;
      interior {
        dna { arch = rustic; mood = warm_hearth; organic = 0.75; }
        architecture { floor_pattern = herringbone; baseboard = trim; wainscot = paneled; ceiling = open_truss; }
        platform stage { on = north; size = (5, 2); height = 0.25b; step_facing = south; place stage_seat {asset=seats.OakChair; facing=south;} }
        mezzanine loft { on = west; depth = 3; y_offset = 4; railing = timber; place loft_goods { asset = storage.Shelving; } }
        alcove hearth_niche { kind = fireplace; wall = north; size = (3, 3); }
        partition divider { style = colonnade; axis = x; at = 8; from = 2; to = 12; doorway_at = 7; doorway_width = 2; }
        place goods { asset = storage.Shelving; against = wall; facing = west; }
        place cupboard { asset = storage.Wardrobe; against = wall; facing = west; }
        place hero_table {asset=tables.SpruceDiningTable; at=(7,1,6);facing=south;}
        place seat_0 {asset=seats.OakChair; at=(7,1,5);facing=south;} place seat_1 {asset=seats.OakChair; at=(6,1,6);facing=east;}
        place seat_2 {asset=seats.OakChair; at=(8,1,7);facing=north;} place seat_3 {asset=seats.OakChair; at=(10,1,5);facing=south;}
        story tavern_meal { on = hero_table; }
        drapery curtains { on = windows; tieback = true; color = "#8b2d2d"; } drapery banner { on = ceiling_span; color = "#c8963e"; }
        lighting { contact_ao_strength = 0.5; }
        sun_shaft { enabled = true; sun_dir = (0.35, -0.72, 0.58); intensity = 0.5; shaft_length = 6.0; }
      }
    }
    facade hall.south { door { at = 3b; size = (1b, 2b); block = door; hinge = left; frame = log; lintel = beam; } window { at = 8b; size = (3b, 2b); y_offset = 1b; glass = glass; sill = sill; lintel = beam; stained_glass_color = "#e8a84a"; } }
    facade hall.north { window { at = 8b; size = (2b, 2b); y_offset = 1b; glass = glass; sill = sill; lintel = beam; } }
  }
  roof { on = hall; style = gable; axis = x; overhang = 1b; pitch = standard; stair = stair; ridge = ridge; gable = plaster; }
}`;

const containsPt = (
  colliders: readonly { from: readonly number[]; to: readonly number[] }[],
  pt: readonly [number, number, number],
) =>
  colliders.some(
    (c) =>
      pt[0] >= c.from[0]! &&
      pt[0] <= c.to[0]! &&
      pt[1] >= c.from[1]! &&
      pt[1] <= c.to[1]! &&
      pt[2] >= c.from[2]! &&
      pt[2] <= c.to[2]!,
  );

registerTest(
  (async () => {
    // 1. Interior wiring, audit, colliders, hooks, GLB & NBT lowering
    const unit = parseStructureSource(INTERIOR_TEST_SRC, 'test_hall.ashfox');
    const floorOp = unit.ops.find((o) => o.op === 'floor');
    const roomOp = floorOp?.op === 'floor' ? floorOp.ops.find((o) => o.op === 'room') : undefined;
    assert.ok(
      roomOp?.op === 'room' &&
        roomOp.interior?.dna?.arch === 'rustic' &&
        roomOp.interior.lighting?.contact_ao_strength === 0.5 &&
        roomOp.interior.sunShaft?.enabled === true,
    );

    const product = compileFurnishedRoom('test_hall', INTERIOR_TEST_SRC);
    const compiled = product.grid.interiors![0]!;
    assert.ok(
      compiled.nbt_lowering.data_version === 3955 &&
        compiled.nbt_lowering.clearance.passed &&
        compiled.nbt_lowering.clearance.min_headroom_b >= 2,
    );
    assert.ok(
      compiled.window_panes.some((p) => p.color === '#e8a84a' && p.double_sided) &&
        compiled.sun_shafts.length > 0 &&
        compiled.contact_ao_strength === 0.5,
    );
    assert.throws(
      () =>
        parseStructureSource(
          INTERIOR_TEST_SRC.replace('contact_ao_strength = 0.5;', 'bounces = 2;'),
          'test_hall.ashfox',
        ),
      /bounces/,
    );
    assert.ok(
      product.interiorAudits?.[0]?.passed &&
        product.interiorAudits[0].score >= 85 &&
        product.playableMeta.interiors?.[0]?.hooks.length,
    );

    const winBlocked = compileFurnishedRoom(
      'test_hall',
      INTERIOR_TEST_SRC.replace('at = 8b; size = (2b, 2b);', 'at = center; size = (2b, 2b);'),
    ).grid.interiors![0]!;
    assert.ok(winBlocked.nbt_lowering.clearance.passed && !winBlocked.audit.passed);
    assert.deepEqual(
      winBlocked.audit.hard_gates.filter((g) => !g.passed).map((g) => g.id),
      ['unblocked_openings', 'canonical_clearance'],
    );
    const dining = compileFurnishedRoom(
      'test_hall',
      INTERIOR_TEST_SRC.replace(
        'SpruceDiningTable; at=(7,1,6);facing=south;',
        'SpruceDiningTable; at=(7,1,6);facing=north;',
      ),
    ).grid.interiors![0]!;
    assert.ok(
      dining.audit.hard_gates.find((g) => g.id === 'canonical_clearance')!.passed &&
        dining.audit.passed,
    );

    const mezBox = compiled.ir.boxes.find((b) => b.semantic_tag === 'volume_mezzanine')!;
    const [pw, , pd] = product.grid.size;
    assert.ok(
      containsPt(product.playableMeta.colliders, [
        (mezBox.from_16[0] + mezBox.to_16[0]) / 32 - pw / 2,
        (mezBox.from_16[1] + mezBox.to_16[1]) / 32,
        (mezBox.from_16[2] + mezBox.to_16[2]) / 32 - pd / 2,
      ]),
    );
    const hookSchemas = new Set(product.hooks?.anchors.map((a) => a.schema) ?? []);
    for (const s of ['std.sit', 'std.door_hinge', 'std.toggle_light', 'std.station', 'std.sfx'])
      assert.ok(hookSchemas.has(s), s);
    const layers = new Set(product.bakedMesh.batches.map((b) => b.layer));
    assert.ok(layers.has('translucent') && !layers.has('sun_shaft' as never));

    const glbFile = (
      await exportStructureGltfResolved(product, 'test_hall', testStructureSource('test_hall'))
    ).files.find((f) => f.path === 'test_hall.glb');
    assert.ok(glbFile?.kind === 'binary');
    const gltf = JSON.parse(
      Buffer.from(
        glbFile.data.subarray(20, 20 + Buffer.from(glbFile.data).readUInt32LE(12)),
      ).toString('utf8'),
    ) as {
      nodes?: { name?: string; extras?: { ashfox?: { hook?: { schema?: string } } } }[];
      extras?: { ashfox?: { hooks?: { anchors?: { schema?: string }[] } } };
      materials?: { alphaMode?: string; doubleSided?: boolean; extras?: Record<string, unknown> }[];
    };
    assert.ok(
      gltf.nodes?.some(
        (n) => n.name?.startsWith('anchor_') && n.extras?.ashfox?.hook?.schema === 'std.sit',
      ),
    );
    assert.ok(gltf.extras?.ashfox?.hooks?.anchors?.some((a) => a.schema === 'std.sfx'));
    assert.ok(!gltf.materials?.some((m) => m.extras?.ashfoxBlendMode === 'additive'));
    assert.ok(
      gltf.materials?.some(
        (m) => m.alphaMode === 'BLEND' && m.doubleSided === true && !m.extras?.ashfoxBlendMode,
      ),
    );
    assert.equal(
      (
        await validator.validateBytes(glbFile.data, {
          externalResourceFunction: async () => {
            throw new Error('GLB must be self-contained');
          },
        })
      ).issues.numErrors,
      0,
    );

    const palNames = new Set(
      decodeStructureNbt(exportStructureNbt(product)).palette.map((p) => p.Name),
    );
    assert.ok(palNames.has('minecraft:oak_slab') || palNames.has('minecraft:dark_oak_log'));
    assert.equal(product.grid.states[product.grid.voxels[(7 * pd + 6) * pw + 7]!]?.block, 'air');

    // 2. Nudged station dedup, sunken floor, alcove inward projection, rotated mezzanine & east wall_line
    const dedup = compileFurnishedRoom(
      'dedup_sunken',
      'ashfox 1\nstructure dedup_sunken { import "std/asset/furniture/low_table" as low; size = (11b, 10b, 11b); palette { stone = stone_bricks; oak = oak_planks; door = oak_door(facing = north, half = lower, hinge = left, open = false); } floor f { at = 0b; height = 5b; room r { from = (1b, 1b); size = (9b, 9b); kind = living; floor = oak; wall = stone; ceiling = oak; interior { dna { arch = rustic; } sunken pit { from = (4, 4); size = (2, 2); height = -0.25b; } place tbl_a { asset = low; } place tbl_b { asset = low; } } } facade r.south { door { at = center; size = (1b, 2b); block = door; } } } }',
    );
    const stHooks = dedup.playableMeta.interiors![0]!.hooks.filter((h) => h.kind === 'station');
    assert.ok(
      stHooks.length === 2 &&
        `${stHooks[0]!.position[0]},${stHooks[0]!.position[2]}` !==
          `${stHooks[1]!.position[0]},${stHooks[1]!.position[2]}`,
    );
    assert.equal(
      literal(
        dedup.grid.states[
          dedup.grid.voxels[(0 * dedup.grid.size[2] + 4) * dedup.grid.size[0] + 4]!
        ]!,
      ),
      'minecraft:oak_slab[type=bottom]',
    );

    const alcove = compileStruct(
      'ashfox 1 structure alcove_carve_test { size = (15b, 10b, 15b); palette { oak = oak_planks; door = oak_door(facing = north, half = lower, hinge = left, open = false); } floor f { at = 0b; height = 7b; room r { from = (2b, 2b); size = (11b, 11b); kind = living; floor = oak; wall = oak; ceiling = oak; interior { dna { arch = rustic; } alcove hearth { kind = fireplace; wall = north; at = 3; size = (3, 3); } } } facade r.south { door { at = center; size = (1b, 2b); block = door; } } } }',
      'alc.ashfox',
    );
    assert.equal(
      literal(
        alcove.grid.states[
          alcove.grid.voxels[(2 * alcove.grid.size[2] + 2) * alcove.grid.size[0] + 7]!
        ]!,
      ),
      'minecraft:oak_planks',
    );
    const alcBoxes = alcove.grid.interiors![0]!.ir.boxes.filter((b) =>
      (b.semantic_tag ?? '').startsWith('alcove_'),
    );
    assert.ok(alcBoxes.length >= 4 && alcBoxes.every((b) => b.from_16[2] >= 48));

    const rotMez = compileFurnishedRoom(
      'rot_mez_test',
      'ashfox 1 structure rot_mez_test { import "std/asset/furniture/oak_chair" as chair; import "std/asset/furniture/spruce_dining_table" as desk; size = (11b, 8b, 11b); palette { stone = stone_bricks; oak = oak_planks; door = oak_door(facing = north, half = lower, hinge = left, open = false); } floor f { at = 0b; height = 6b; room r { from = (0b, 0b); size = (11b, 11b); kind = living; floor = oak; wall = stone; ceiling = oak; interior { dna { arch = rustic; organic = 0; } mezzanine loft { on = north; depth = 3; y_offset = 4; railing = timber; place loft_seat { asset=chair; } } place rot_tbl { asset=desk; at=(5,1,4); facing=north; rotate = 90; } } } facade r.south { door { at = center; size = (1b, 2b); block = door; } } } }',
    );
    const rmInt = rotMez.grid.interiors![0]!;
    const deckBox = rmInt.ir.boxes.find((b) => b.semantic_tag === 'volume_mezzanine')!;
    assert.deepEqual(
      [
        deckBox.to_16[1],
        rmInt.custom_mounts.find((m) => m.id === 'loft_seat')!.at_16[1],
        rmInt.playable_meta.hooks.find((h) => h.kind === 'sit' && h.prop_id === 'loft_seat')!
          .position[1],
      ],
      [64, 64, 4.5],
    );
    assert.equal(
      containsPt(rotMez.playableMeta.colliders, [
        5.5 - rotMez.grid.size[0] / 2,
        1.95,
        5.5 - rotMez.grid.size[2] / 2,
      ]),
      true,
    );

    const [s1, s2] =
      compileFurnishedRoom(
        'east_wall_line_test',
        'ashfox 1 structure east_wall_line_test { import "std/asset/furniture/spruce_dining_table" as desk; size = (11b, 9b, 11b); palette { oak = oak_planks; door = oak_door(facing = north, half = lower, hinge = left, open = false); } floor f { at = 0b; height = 7b; room r { from = (0b, 0b); size = (11b, 11b); kind = living; floor = oak; wall = oak; ceiling = oak; interior { dna { arch = rustic; organic = 0; } wall_line { on = east; place s1 {asset=desk;} place s2 {asset=desk;} } } } facade r.south { door { at = center; size = (1b, 2b); block = door; } } } }',
      ).grid.interiors![0]!.input.props ?? [];
    assert.deepEqual(
      [s1?.at, s2?.at],
      [
        [9, 1, 1],
        [9, 1, 3],
      ],
    );

    // 3. Placed prefab wing rotation, yaw collision, drapery bounds & multi-room prefab rotate
    const placedRoom = compileFurnishedRoom(
      'placed_host',
      'ashfox 1\nstructure placed_host { import "std/asset/furniture/seating" as seats; import "std/asset/furniture/tables" as tables; import "std/asset/furniture/low_table" as low; size = (28b, 10b, 20b); palette { grass = grass_block; stone = stone_bricks; oak = oak_planks; door = oak_door(facing = north, half = lower, hinge = left, open = false); } box { from = (0b, 0b, 0b); to = (27b, 0b, 19b); block = grass; } prefab wing { floor f { at = 0b; height = 7b; room r { from = (1b, 1b); size = (8b, 8b); kind = living; floor = oak; wall = stone; ceiling = oak; interior { dna { arch = rustic; organic = 0; } platform dais { from = (2, 2); size = (3, 2); height = 0.25b; } platform dais_def { height = 4u; } alcove alc_def { kind = display; } partition p_mid { style = screen; axis = x; } mezzanine loft { on = north; depth = 2; y_offset = 4; railing = timber; } place lt_def { asset = low; at = (2, 1, 2); facing = east; } place c_ctr {asset=seats.OakChair;} wall_line { on = south; place wl_t {asset=tables.SideTable;} place wl_c {asset=seats.OakChair;} } wall_line { on = [north, east]; place desk {asset=tables.SideTable;} story tavern_meal { on = desk; } } drapery chains { from = (32, 64, 32); to = (96, 80, 96); } } } facade r.south { door { at = center; size = (1b, 2b); block = door; } } } } place wing { at = (15b, 0b, 3b); rotate = 90; } }',
    ).grid.interiors![0]!;
    const placedDais = placedRoom.ir.boxes.find((b) => b.semantic_tag === 'volume_platform')!;
    const [rb0, rb1] = [placedRoom.input.bounds_from, placedRoom.input.bounds_to];
    assert.ok(
      placedDais.from_16[0] >= rb0[0] * 16 &&
        placedDais.to_16[0] <= rb1[0] * 16 &&
        placedDais.from_16[2] >= rb0[2] * 16 &&
        placedDais.to_16[2] <= rb1[2] * 16,
    );
    const gp = (id: string) => placedRoom.input.props?.find((p) => p.id === id);
    const gv = (k: string, id?: string) =>
      placedRoom.input.volumes.find((v) => v.kind === k && (!id || v.id === id));
    const [loftV, daisV, midV, alcV] = [
      gv('mezzanine'),
      gv('platform', 'dais_def'),
      gv('partition'),
      gv('alcove'),
    ];
    const [wlT, wlC] = [gp('wl_t'), gp('wl_c')];
    const [st0, st1] = placedRoom.playable_meta.hooks.filter(
      (h) => h.kind === 'station' && h.station_kind === 'tavern_meal',
    );
    assert.deepEqual(
      placedRoom.input.stories?.map((s) => s.on_target),
      ['desk@north_0', 'desk@east_1'],
    );
    assert.ok(
      gp('desk@north_0') &&
        gp('desk@east_1') &&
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
        placedRoom.input.draperies?.[0]?.from_16,
        placedRoom.input.draperies?.[0]?.to_16,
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

    const yawSrc =
      'ashfox 1\nstructure yaw_col { import "./wall_lantern.ashfox" as lamp; size = (11b, 8b, 11b); palette { oak = oak_planks; door = oak_door(facing = north, half = lower, hinge = left, open = false); } floor f { at = 0b; height = 6b; room r { from = (0b, 0b); size = (11b, 11b); kind = living; floor = oak; wall = oak; ceiling = oak; interior { dna { arch = rustic; organic = 0; } place m_east { asset = lamp; at = (1, 1, 7); facing = east; } } } facade r.south { door { at = center; size = (1b, 2b); block = door; } } } }';
    assert.throws(
      () => compileWithModels('yaw.ashfox', yawSrc),
      (e: unknown) =>
        e instanceof StructureInputError &&
        e.detail.code === 'structure.missing-model' &&
        e.message.includes('yaw.ashfox#lamp'),
    );
    const mounted = compileWithModels('yaw.ashfox', yawSrc, {
      'yaw.ashfox#lamp': compileTestModels(['wall_lantern']).get('wall_lantern')!.model,
    });
    assert.ok(mounted.bakedMesh.instances.length === 1);
    assert.deepEqual(mounted.grid.interiors![0]!.custom_mounts[0]?.at_16, [24.5, 16, 120]);
    const yaw = compileFurnishedRoom(
      'yaw_col',
      yawSrc
        .replace(
          'import "./wall_lantern.ashfox" as lamp;',
          'import "std/asset/furniture/oak_chair" as chair; import "std/asset/furniture/side_table" as desk;',
        )
        .replace(
          'place m_east { asset = lamp; at = (1, 1, 7); facing = east; }',
          'place subject { asset=chair; at=(4,1,4); facing=north; rotate=90; } place second { asset=chair; at=(6,1,3); facing=south; rotate=90; } place cab_hit { asset=desk; at=(6,1,3); facing=south; } wall_line { on = [north, south]; place wl_c {asset=chair;} }',
        ),
    );
    const yawRoom = yaw.grid.interiors![0]!;
    const key = yawRoom.custom_mounts.find((m) => m.id === 'subject')!.asset_alias;
    assert.ok(
      new Set(yawRoom.ir.boxes.map((b) => b.id)).size === yawRoom.ir.boxes.length &&
        yaw.bakedMesh.instances.length === 5 &&
        yaw.bakedMesh.instances.filter((m) => m.assetKey === key).length === 4 &&
        new Set(yaw.bakedMesh.instances.map((m) => m.assetKey)).size === 2,
    );
    const seats = yawRoom.playable_meta.hooks.filter((h) => h.kind === 'sit');
    assert.ok(seats.length === 4 && new Set(seats.map((h) => h.id)).size === 4);
    for (const [id, position, facing] of [
      ['subject', [4.5, 1.5, 4.5], 'east'],
      ['second', [6.5, 1.5, 3.5], 'west'],
    ] as const) {
      const h = seats.find((x) => x.id === `r:${id}:seat_0`)!;
      assert.deepEqual([h.position, h.facing], [position, facing]);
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
    assert.throws(() =>
      parseStructureSource(
        'ashfox 1 structure d { size = (9b, 6b, 9b); floor f { at = 0b; height = 5b; room r { from = (0b, 0b); size = (9b, 9b); kind = living; interior { drapery noren { split_panels = 1000000000; } } } } }',
        'd.ashfox',
      ),
    );

    const mr = compileFurnishedRoom(
      'mr',
      'ashfox 1 structure mr { import "std/asset/furniture/side_table" as desk; import "std/asset/furniture/holo_screen" as screen; size = (17b, 7b, 9b); palette { oak = oak_planks; door = oak_door(facing = north, half = lower, hinge = left, open = false); } floor f { at = 0b; height = 5b; room r1 { from = (1b, 1b); size = (7b, 7b); kind = living; floor = oak; wall = oak; ceiling = oak; interior { place scr { asset = screen; at = (4, 1, 4); facing = north; } } } room r2 { from = (9b, 1b); size = (7b, 7b); kind = living; floor = oak; wall = oak; ceiling = oak; interior { place scr { asset = screen; at = (12, 1, 4); facing = north; } place t1 { asset=desk; at = (10, 1, 2); } place t2 { asset=desk; at = (14, 1, 2); } story tavern_meal { on = t1; } story tavern_meal { on = t2; } drapery chains { from = (160, 64, 32); to = (192, 64, 32); } drapery chains { from = (208, 64, 32); to = (240, 64, 32); } } } facade r1.south { door { at = center; size = (1b, 2b); block = door; } } facade r2.south { door { at = center; size = (1b, 2b); block = door; } } } }',
    );
    const mrLights = new Set(mr.playableMeta.lights.map((l) => l.id)),
      r2Boxes = mr.grid.interiors![1]!.ir.boxes;
    assert.ok(
      new Set(r2Boxes.map((b) => b.id)).size === r2Boxes.length &&
        new Set(mr.grid.interiors![1]!.input.draperies!.map((d) => d.id)).size === 2,
    );
    const mrToggles = mr.grid
      .interiors!.flatMap((i) => i.playable_meta.hooks)
      .filter((h) => h.kind === 'toggle_light')
      .map((h) => h.light_id);
    assert.ok(
      mrToggles.length >= 8 &&
        mrToggles.every((id) => mrLights.has(id)) &&
        new Set(mrToggles).size === mrToggles.length,
    );

    const stRes = compileFurnishedRoom(
      'st_int',
      'ashfox 1 structure st_int { import "std/asset/furniture/oak_chair" as chair; size = (29b, 7b, 19b); palette { oak = oak_planks; door = oak_door(facing = north, half = lower, hinge = left, open = false); } prefab wing { floor f { at = 0b; height = 5b; room r { from = (1b, 1b); size = (7b, 7b); kind = living; floor = oak; wall = oak; ceiling = oak; interior { place c1 { asset=chair; at = (3, 1, 3); facing = north; } } } facade r.south { door { at = center; size = (1b, 2b); block = door; } } } } prefab tr { floor f2 { at = 0b; height = 5b; room tr_r { from = (1b, 1b); size = (7b, 7b); kind = living; floor = oak; wall = oak; ceiling = oak; interior { place fc { asset=chair; at = (3.25, 1, 3.25); facing = north; } } } facade tr_r.south { door { at = center; size = (1b, 2b); block = door; } } } } place wing { at = (15b, 0b, 15b); rotate = 180; } place tr { at = (20b, 0b, 0b); } }',
    );
    const stSit = stRes.playableMeta.interiors![0]!.hooks.find((h) => h.id === 'r:c1:seat_0')!;
    assert.deepEqual(
      [
        stSit.position,
        stRes.grid.interiors![0]!.custom_mounts.find((m) => m.id === 'c1')!.at_16,
        stSit.kind === 'sit' ? stSit.facing : '',
        stRes.grid.interiors![1]!.input.props!.find((p) => p.id === 'fc')!.at,
      ],
      [[12.5, 1.5, 12.5], [200, 16, 200], 'south', [23.25, 1, 3.25]],
    );
    console.log('ashfox interior wiring integration tests ok');
  })(),
);
