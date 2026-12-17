import assert from 'node:assert/strict';
import type { PlayableInteriorHook } from '../../src/compiler/structure/interior/contract';
import { mergeInteriorHooks } from '../../src/compiler/structure/interior/hooksBridge';
import {
  STD_SCHEMAS,
  getStdSchema,
  parseHooksSource,
  parseStructureSource,
  validateHooksUnit,
  type StructureGrid,
} from '../../src/index';
import { MAX_STRUCTURE_DIM } from '../../src/project/structure/contract';
import { emitGodotHookSchemas } from '../../src/sdk/godot/hookSchemas';
import { emitThreeHookSchemas } from '../../src/sdk/three/hookSchemas';
import { emitUnityHookSchemas } from '../../src/sdk/unity/hookSchemas';
import { compileFurnishedRoom, furnitureFixture } from '../support/camera';
import { roomSeries } from '../support/roomseries';
import { compileStruct } from './structfixture';

const PAL =
  'stone = stone_bricks; oak = oak_planks; plaster = white_terracotta; log = dark_oak_log(axis = y); beam = dark_oak_log(axis = x); spruce = spruce_planks; door = dark_oak_door(facing = north, half = lower, hinge = left, open = false);';
const roomTemplate = (
  name: string,
  seed: number,
  size: string,
  room: string,
  facades: string,
  imports = '',
) =>
  `ashfox 1\nstructure ${name} { ${imports} density = 2; seed = ${seed}; size = (${size}); palette { ${PAL} } floor main { at = 0b; height = 7b; ${room} ${facades} } }`;

// 1. Interior anchors use registered std schemas; hinge side/pivot_offset & spatial audio defaults.
const rustic = compileFurnishedRoom(
  'rustic_doors',
  roomTemplate(
    'rustic_doors',
    42,
    '13b, 10b, 13b',
    'room hall { from = (1b, 1b); size = (11b, 11b); kind = tavern; plinth = stone; floor = oak; wall = plaster; frame = log; ceiling = spruce; interior { dna { arch = rustic; mood = warm_hearth; organic = 0.5; } alcove hearth_niche { kind = fireplace; wall = north; size = (3, 3); } place hero_table {asset=tables.SpruceDiningTable;} place seat_0 {asset=seats.OakChair;} place seat_1 {asset=seats.OakChair;} } }',
    'facade hall.south { door { at = 2b; size = (1b, 2b); block = door; hinge = left; frame = log; lintel = beam; } door { at = 7b; size = (1b, 2b); block = door; hinge = right; frame = log; lintel = beam; } } facade hall.east { door { at = 5b; size = (1b, 2b); block = door; hinge = right; frame = log; lintel = beam; } }',
    'import "std/asset/furniture/seating" as seats; import "std/asset/furniture/tables" as tables;',
  ),
);
assert.ok(rustic.hooks && rustic.hooks.anchors.length > 0);
for (const anchor of rustic.hooks.anchors) {
  const schema = getStdSchema(anchor.schema);
  assert.ok(schema && schema.targets.includes('anchor'), anchor.schema);
  const fields = new Set(schema.fields.map((f) => f.name));
  for (const key of Object.keys(anchor.props)) assert.ok(fields.has(key), key);
}
const hinges = rustic.hooks.anchors.filter((a) => a.schema === 'std.door_hinge');
const leftHinge = hinges.find((a) => a.props.side === 'left')!;
const rightHinges = hinges.filter((a) => a.props.side === 'right');
assert.deepEqual(
  [
    hinges.length,
    rightHinges.length,
    leftHinge.props.swing_deg,
    leftHinge.props.locked,
    'mode' in leftHinge.props,
    leftHinge.props.pivot_offset,
  ],
  [3, 2, 90, false, false, [-0.5, 0, 0]],
);
const southR = rightHinges.find((a) => a.normal[2] === 1)!,
  eastR = rightHinges.find((a) => a.normal[0] === 1)!;
assert.deepEqual(
  [southR.props.swing_deg, southR.props.pivot_offset, eastR.props.pivot_offset],
  [90, [0.5, 0, 0], [0, 0, 0.5]],
);
const sfx = rustic.hooks.anchors.find((a) => a.schema === 'std.sfx')!;
assert.deepEqual(
  [sfx.props.cue_kind, sfx.props.gain_db, sfx.props.loop, sfx.props.volume, sfx.props.pitch],
  ['hearth_crackle', -8, true, 1, 1],
);

// 2. Sliding doors & partitions (normal + large >32b) emit std.door_slide, never std.door_hinge.
const shoji = compileStruct(
  roomTemplate(
    'shoji_room',
    99,
    '13b, 10b, 13b',
    'room tea_room { from = (1b, 1b); size = (11b, 11b); kind = study; plinth = stone; floor = oak; wall = plaster; frame = log; ceiling = spruce; interior { dna { arch = japanese; mood = warm_hearth; organic = 0.25; } partition screen { style = sliding_shoji; axis = x; at = 6; from = 2; to = 10; doorway_at = 5; doorway_width = 2; } } }',
    'facade tea_room.south { door { at = 4b; size = (1b, 2b); block = door; hinge = left; frame = log; lintel = beam; } }',
  ),
  'shoji_room.ashfox',
);
const slides = shoji.hooks!.anchors.filter((a) => a.schema === 'std.door_slide');
const partSlide = slides.find((a) => a.props.target_id === 'screen')!;
assert.deepEqual(
  [
    shoji.hooks!.anchors.filter((a) => a.schema === 'std.door_hinge').length,
    slides.length,
    slides.some((a) => a.props.travel === 1),
    partSlide.props.travel,
    partSlide.props.locked,
    'swing_deg' in partSlide.props,
    'mode' in partSlide.props,
  ],
  [0, 2, true, 2, false, false, false],
);

const largeShoji = compileStruct(
  roomTemplate(
    'large_shoji_hall',
    101,
    '48b, 10b, 13b',
    'room grand_hall { from = (1b, 1b); size = (46b, 11b); kind = study; plinth = stone; floor = oak; wall = plaster; frame = log; ceiling = spruce; interior { dna { arch = japanese; mood = warm_hearth; organic = 0.25; } partition grand_screen { style = sliding_shoji; axis = x; at = 6; from = 2; to = 45; doorway_at = 3; doorway_width = 40; } } }',
    'facade grand_hall.south { door { at = 4b; size = (1b, 2b); block = door; hinge = left; frame = log; lintel = beam; } }',
  ),
  'large_shoji_hall.ashfox',
);
assert.equal(
  largeShoji.hooks!.anchors.find(
    (a) => a.schema === 'std.door_slide' && a.props.target_id === 'grand_screen',
  )?.props.travel,
  40,
);

// 3. Authored hooks validation, generated hook fail-closed range checks & SDK bindings.
assert.equal(
  validateHooksUnit(
    parseHooksSource(
      'ashfox 1\nstructure authored_interior { anchor slide_1 : std.door_slide { at = (1b, 0b, 1b); facing = south; travel = 2b; target_id = "shoji_1"; } anchor light_1 : std.toggle_light { at = (2b, 2b, 2b); color = "#ffaa44"; default_on = false; light_id = "lamp_1"; } anchor bench_1 : std.station { at = (3b, 0b, 3b); facing = north; station_kind = "workbench"; } anchor hearth_sfx : std.sfx { at = (4b, 1b, 4b); sound = "ambient/hearth_crackle"; cue_kind = "hearth_crackle"; gain_db = -8db; radius = 8; loop = true; } anchor seat_1 : std.sit { at = (5b, 0b, 5b); prop_id = "chair_1"; } anchor door_r : std.door_hinge { at = (6b, 0b, 6b); side = right; swing_deg = 95deg; pivot_offset = (0.5b, 0b, 0b); target_id = "door_1"; } anchor door_plain_pivot : std.door_hinge { at = (7b, 0b, 6b); side = left; pivot_offset = (-0.5, 0, 0); } }',
      'authored_interior.ashfox',
    ).unit,
  ).ok,
  true,
);
const authoredBad = validateHooksUnit(
  parseHooksSource(
    `ashfox 1\nstructure authored_bad { anchor bad_hinge_unit : std.door_hinge { at = (0b, 0b, 0b); swing_deg = 1b; mode = slide; } anchor bad_hinge_range : std.door_hinge { at = (1b, 0b, 0b); swing_deg = 5deg; } anchor bad_hinge_pivot_deg : std.door_hinge { at = (1b, 0b, 1b); pivot_offset = (90deg, 0deg, 0deg); } anchor bad_hinge_pivot_time : std.door_hinge { at = (1b, 0b, 2b); pivot_offset = (1s, 0s, 0s); } anchor bad_slide_unit : std.door_slide { at = (2b, 0b, 0b); travel = 90deg; } anchor bad_slide_range : std.door_slide { at = (3b, 0b, 0b); travel = 0b; } anchor bad_slide_over_max : std.door_slide { at = (3b, 0b, 1b); travel = ${MAX_STRUCTURE_DIM + 1}b; } anchor bad_sfx_gain : std.sfx { at = (4b, 0b, 0b); sound = "ambient/chime"; gain_db = -80db; } }`,
    'authored_bad.ashfox',
  ).unit,
);
const badCodes = new Set(authoredBad.diagnostics.map((d) => d.code));
assert.ok(
  !authoredBad.ok &&
    badCodes.has('hooks.invalid-property-unit') &&
    badCodes.has('hooks.unknown-property') &&
    badCodes.has('hooks.out-of-range'),
);
assert.equal(
  authoredBad.diagnostics.filter(
    (d) => d.code === 'hooks.invalid-property-unit' && d.token === 'pivot_offset',
  ).length,
  2,
);

const withHook = (hook: PlayableInteriorHook): StructureGrid => ({
  ...rustic.grid,
  interiors: [
    {
      ...rustic.grid.interiors![0]!,
      playable_meta: { ...rustic.grid.interiors![0]!.playable_meta, hooks: [hook] },
    },
  ],
});
for (const hook of [
  {
    kind: 'hinge',
    id: 'bad_hinge',
    position: [2, 0, 2],
    facing: 'south',
    pivot: [1.5, 0, 2],
    travel: 1,
    target_id: 'door_0',
  },
  {
    kind: 'slide',
    id: 'bad_slide',
    position: [2, 0, 2],
    facing: 'south',
    pivot: [2, 0, 2],
    travel: 0,
    target_id: 'slide_0',
  },
  {
    kind: 'slide',
    id: 'bad_slide_over_max',
    position: [2, 0, 2],
    facing: 'south',
    pivot: [2, 0, 2],
    travel: MAX_STRUCTURE_DIM + 1,
    target_id: 'slide_over',
  },
] as const) {
  assert.throws(() => mergeInteriorHooks(withHook(hook), undefined), /hooks\.out-of-range/);
}

const three = emitThreeHookSchemas(STD_SCHEMAS),
  unity = emitUnityHookSchemas(STD_SCHEMAS).join('\n'),
  godot = emitGodotHookSchemas(STD_SCHEMAS).join('\n');
for (const name of ['StdDoorHinge', 'StdDoorSlide', 'StdToggleLight', 'StdStation', 'StdSfx']) {
  assert.ok(
    three.includes(`export interface ${name}`) &&
      unity.includes(`public sealed class ${name}`) &&
      godot.includes(`class ${name}:`),
    name,
  );
}
assert.match(
  godot,
  new RegExp(`@export_range\\(0\\.1, ${MAX_STRUCTURE_DIM}\\)\\n\\s+var travel: float = 1`),
);
assert.match(godot, /@export_range\(15, 180\)\n\s+var swing_deg: float = 90/);
assert.match(godot, /# range: -60\.\.12\n\s+var gain_db: Variant = null/);
assert.match(godot, /@export var locked: bool = false/);
assert.doesNotMatch(godot, /@export_range\([^)]*\)\n\s*@export\b/);
assert.doesNotMatch(godot, /@export_range\([^)]*\)\n\s*var\s+\w+:\s*Variant\b/);
console.log('inthooks.test.ts passed');

// 4. Seat profiles, sit-hook facing/rotation parity & dining_set rejection.
{
  const seats = [
    ['TapStool', 10, 6, 'seat'],
    ['DeskChair', 9, 17, 'pad'],
    ['FloorCushion', 3, 3, 'pad'],
  ] as const;
  const facings = ['north', 'east', 'south', 'west'] as const;
  for (const dir of facings) {
    const product = compileFurnishedRoom(
      'seats',
      `ashfox 1 structure seats { import "std/asset/furniture/seating" as seats; size=(19b,8b,12b); palette { oak=oak_planks; } floor f { at=0b; height=6b; room r { from=(1b,1b); size=(17b,10b); floor=oak; wall=oak; ceiling=oak; interior { ${seats.map(([n], i) => `place chair_${i} { asset = seats.${n}; at = (${4 + 5 * i},1,5); facing = ${dir}; }`).join(' ')} } } } }`,
    );
    const room = product.grid.interiors![0]!;
    for (const [i, [name, height, count, part]] of seats.entries()) {
      const mount = room.custom_mounts.find((m) => m.id === `chair_${i}`)!;
      const cubes = Object.values(product.customModels[mount.asset_alias]!.scene.nodes).filter(
        (n) => n.kind === 'cube',
      );
      const seat = cubes.find((c) => c.name.endsWith(part));
      assert.ok(
        cubes.length === count &&
          seat?.bounds?.to[1] === height &&
          seat.bounds.from[0] + seat.bounds.to[0] === 0 &&
          seat.bounds.from[2] + seat.bounds.to[2] === 0,
        name,
      );
      if (name === 'DeskChair')
        assert.ok(
          cubes.filter((c) => c.name.includes('caster_')).length === 4 &&
            cubes.some((c) => c.name.includes('spine')),
        );
      const hook = room.playable_meta.hooks.find(
        (h) => h.kind === 'sit' && h.prop_id === `chair_${i}`,
      );
      assert.ok(hook?.kind === 'sit' && hook.facing === dir);
      const [x, y, z] = mount.at_16;
      assert.deepEqual(hook.position, [x / 16, (y + height) / 16, z / 16]);
    }
  }
  const compileSeat = roomSeries();
  for (const [asset, count] of [
    ['oak_chair', 1],
    ['oak_bench', 2],
    ['parlor_sofa', 2],
    ['chapel_pew', 2],
  ] as const) {
    for (const [turn, facing] of facings.entries()) {
      const { room, mount } = furnitureFixture(asset, facing, 0, compileSeat);
      const hooks = room.playable_meta.hooks.filter((h) => h.kind === 'sit');
      assert.ok(
        hooks.length === count &&
          new Set(hooks.map((h) => h.position.join(','))).size === count &&
          mount.facing === facing,
        asset,
      );
      const { from, to } = mount.colliders[0]!;
      for (const h of hooks)
        assert.ok(
          h.prop_id === 'subject' &&
            h.facing === facing &&
            h.position[1] === 1.5 &&
            h.position.every((v, i) => v >= from[i]! && v <= to[i]!),
        );
      const rot = furnitureFixture(asset, 'north', turn * 90, compileSeat);
      assert.deepEqual(
        rot.room.playable_meta.hooks
          .filter((h) => h.kind === 'sit')
          .map((h) => [h.position, h.facing]),
        hooks.map((h) => [h.position, h.facing]),
      );
    }
  }
  const diningSrc = (body: string) =>
    `ashfox 1 structure dining { import "std/asset/furniture/tables" as tables; import "std/asset/furniture/seating" as seats; size=(16b,7b,16b); palette {oak=oak_planks;} floor f {at=0b;height=5b;room r {from=(1b,1b);size=(14b,14b);floor=oak;wall=oak;ceiling=oak; interior { ${body} } } } }`;
  for (const n of [0, 1, 4, 6, 7, 9])
    assert.throws(
      () => parseStructureSource(diningSrc(`dining_set meal {seats=${n};}`), 'dining.ashfox'),
      /dining_set/,
    );
  for (const n of [1, 2, 4, 6]) {
    const src = diningSrc(
      `place meal {asset=tables.SpruceDiningTable; at=(6,1,7); facing=north;} ${Array.from({ length: n }, (_, i) => `place seat_${i} {asset=seats.OakChair;at=(${4 + 2 * (i % 3)},1,${i < 3 ? 6 : 8});facing=${i < 3 ? 'south' : 'north'};}`).join(' ')}`,
    );
    const room = compileFurnishedRoom('dining', src).grid.interiors![0]!;
    assert.deepEqual(
      room.custom_mounts,
      compileFurnishedRoom('dining', src).grid.interiors![0]!.custom_mounts,
    );
    const hooks = room.playable_meta.hooks.filter((h) => h.kind === 'sit');
    assert.ok(hooks.length === n && new Set(hooks.map((h) => h.position.join(','))).size === n);
    for (const h of hooks) {
      const i = Number(h.prop_id.slice(5));
      assert.equal(h.facing, i < 3 ? 'south' : 'north');
      assert.deepEqual(h.position, [4.5 + 2 * (i % 3), 1.5, i < 3 ? 6.5 : 8.5]);
    }
  }
}
