import { compileFurnishedRoom } from '../support/camera';
import { testStructureCatalog } from '../support/look';
import assert from 'node:assert/strict';
import path from 'node:path';
import {
  STD_SCHEMAS,
  compileStructureUnits,
  getStdSchema,
  parseHooksSource,
  parseStructureSource,
  validateHooksUnit,
  type StructureGrid,
  type StructureSourceUnit,
} from '../../src/index';
import { MAX_STRUCTURE_DIM } from '../../src/project/structure/contract';
import { mergeInteriorHooks } from '../../src/compiler/structure/interior/hooksBridge';
import type { PlayableInteriorHook } from '../../src/compiler/structure/interior/contract';
import { emitGodotHookSchemas } from '../../src/sdk/godot/hookSchemas';
import { emitThreeHookSchemas } from '../../src/sdk/three/hookSchemas';
import { emitUnityHookSchemas } from '../../src/sdk/unity/hookSchemas';

const rel = (owner: string, spec: string): string =>
  path.posix.normalize(path.posix.join(path.posix.dirname(owner), spec));

const RUSTIC_DOORS_SRC = `ashfox 1
structure rustic_doors { import "std/asset/furniture/seating" as seats; import "std/asset/furniture/tables" as tables;
  density = 2;
  seed = 42;
  size = (13b, 10b, 13b);
  data_version = 3955;

  palette {
    stone = "minecraft:stone_bricks";
    oak = "minecraft:oak_planks";
    plaster = "minecraft:white_terracotta";
    log = "minecraft:dark_oak_log[axis=y]";
    beam = "minecraft:dark_oak_log[axis=x]";
    spruce = "minecraft:spruce_planks";
    door = "minecraft:dark_oak_door[facing=north,half=lower,hinge=left,open=false]";
  }

  floor main {
    y = 0b;
    height = 7b;
    room hall {
      from = (1b, 1b);
      size = (11b, 11b);
      kind = tavern;
      plinth = stone;
      floor = oak;
      wall = plaster;
      frame = log;
      ceiling = spruce;
      interior {
        dna { arch = rustic; mood = warm_hearth; organic = 0.5; }
        alcove hearth_niche { kind = fireplace; wall = north; width = 3; height = 3; }
        place hero_table {asset=tables.SpruceDiningTable;} place seat_0 {asset=seats.OakChair;} place seat_1 {asset=seats.OakChair;}

      }
    }
    facade hall.south {
      door { at = 2b; width = 1b; height = 2b; block = door; hinge = left; frame = log; lintel = beam; }
      door { at = 7b; width = 1b; height = 2b; block = door; hinge = right; frame = log; lintel = beam; }
    }
    facade hall.east {
      door { at = 5b; width = 1b; height = 2b; block = door; hinge = right; frame = log; lintel = beam; }
    }
  }
}
`;

const JAPANESE_SLIDE_SRC = `ashfox 1
structure shoji_room {
  density = 2;
  seed = 99;
  size = (13b, 10b, 13b);
  data_version = 3955;

  palette {
    stone = "minecraft:stone_bricks";
    oak = "minecraft:oak_planks";
    plaster = "minecraft:white_terracotta";
    log = "minecraft:dark_oak_log[axis=y]";
    beam = "minecraft:dark_oak_log[axis=x]";
    spruce = "minecraft:spruce_planks";
    door = "minecraft:dark_oak_door[facing=north,half=lower,hinge=left,open=false]";
  }

  floor main {
    y = 0b;
    height = 7b;
    room tea_room {
      from = (1b, 1b);
      size = (11b, 11b);
      kind = study;
      plinth = stone;
      floor = oak;
      wall = plaster;
      frame = log;
      ceiling = spruce;
      interior {
        dna { arch = japanese; mood = warm_hearth; organic = 0.25; }
        partition screen { style = sliding_shoji; axis = x; at = 6; from = 2; to = 10; doorway_at = 5; doorway_width = 2; }
      }
    }
    facade tea_room.south {
      door { at = 4b; width = 1b; height = 2b; block = door; hinge = left; frame = log; lintel = beam; }
    }
  }
}
`;

const compileSource = (file: string, source: string) => {
  const unit = parseStructureSource(source, file);
  const units = new Map<string, StructureSourceUnit>([[file, unit]]);
  return compileStructureUnits(testStructureCatalog, file, units, {}, rel);
};

// 1. Every generated interior anchor maps to a registered anchor-compatible std schema.
const rustic = compileFurnishedRoom('rustic_doors', RUSTIC_DOORS_SRC);
assert.ok(rustic.hooks && rustic.hooks.anchors.length > 0);
for (const anchor of rustic.hooks.anchors) {
  const schema = getStdSchema(anchor.schema);
  assert.ok(schema, `Generated anchor "${anchor.id}" uses unregistered schema "${anchor.schema}"`);
  assert.ok(
    schema.targets.includes('anchor'),
    `Schema "${anchor.schema}" for generated anchor "${anchor.id}" does not permit anchor target`,
  );
  const fieldNames = new Set(schema.fields.map((f) => f.name));
  for (const key of Object.keys(anchor.props)) {
    assert.ok(fieldNames.has(key), `Undeclared prop "${key}" on "${anchor.schema}"`);
  }
}

// 2. Left-hinge and right-hinge doors preserve side, swing_deg (degrees), and pivot_offset semantics.
const hingeAnchors = rustic.hooks.anchors.filter((a) => a.schema === 'std.door_hinge');
assert.equal(hingeAnchors.length, 3, 'Expected 3 hinged door anchors');
const leftHinge = hingeAnchors.find((a) => a.props.side === 'left');
const rightHinges = hingeAnchors.filter((a) => a.props.side === 'right');
assert.ok(leftHinge, 'Expected a left-hinged door anchor');
assert.equal(rightHinges.length, 2, 'Expected 2 right-hinged door anchors (south + east walls)');
assert.equal(leftHinge.props.swing_deg, 90);
assert.equal(leftHinge.props.locked, false);
assert.equal('mode' in leftHinge.props, false);
assert.deepEqual(leftHinge.props.pivot_offset, [-0.5, 0, 0]);

const southRightHinge = rightHinges.find((a) => a.normal[2] === 1);
const eastRightHinge = rightHinges.find((a) => a.normal[0] === 1);
assert.ok(southRightHinge, 'Expected right-hinged door on south wall');
assert.ok(eastRightHinge, 'Expected right-hinged door on east wall');
assert.equal(southRightHinge.props.swing_deg, 90);
assert.deepEqual(southRightHinge.props.pivot_offset, [0.5, 0, 0]);
assert.deepEqual(eastRightHinge.props.pivot_offset, [0, 0, 0.5]);

// Verify spatial audio emitter anchor uses std.sfx with schema defaults applied.
const sfxAnchor = rustic.hooks.anchors.find((a) => a.schema === 'std.sfx');
assert.ok(sfxAnchor, 'Expected interior spatial audio anchor');
assert.equal(sfxAnchor.props.cue_kind, 'hearth_crackle');
assert.equal(sfxAnchor.props.gain_db, -8);
assert.equal(sfxAnchor.props.loop, true);
assert.equal(sfxAnchor.props.volume, 1);
assert.equal(sfxAnchor.props.pitch, 1);

// 3. Sliding doors and sliding partitions emit std.door_slide with block travel units, not std.door_hinge.
const shoji = compileSource('shoji_room.ashfox', JAPANESE_SLIDE_SRC);
assert.ok(shoji.hooks);
const slideAnchors = shoji.hooks.anchors.filter((a) => a.schema === 'std.door_slide');
assert.equal(
  shoji.hooks.anchors.filter((a) => a.schema === 'std.door_hinge').length,
  0,
  'Sliding doors must not use std.door_hinge',
);
assert.equal(slideAnchors.length, 2, 'Expected 2 std.door_slide anchors (door + shoji partition)');
const doorSlide = slideAnchors.find((a) => a.props.travel === 1);
const partitionSlide = slideAnchors.find((a) => a.props.target_id === 'screen');
assert.ok(doorSlide, 'Expected 1-block sliding door travel');
assert.ok(partitionSlide, 'Expected sliding partition anchor');
assert.equal(partitionSlide.props.travel, 2);
assert.equal(partitionSlide.props.locked, false);
assert.equal('swing_deg' in partitionSlide.props, false);
assert.equal('mode' in partitionSlide.props, false);

// 3b. Large sliding partition (>32 blocks, within MAX_STRUCTURE_DIM) compiles without clamping travel.
const LARGE_SLIDE_SRC = `ashfox 1
structure large_shoji_hall {
  density = 2;
  seed = 101;
  size = (48b, 10b, 13b);
  data_version = 3955;

  palette {
    stone = "minecraft:stone_bricks";
    oak = "minecraft:oak_planks";
    plaster = "minecraft:white_terracotta";
    log = "minecraft:dark_oak_log[axis=y]";
    beam = "minecraft:dark_oak_log[axis=x]";
    spruce = "minecraft:spruce_planks";
    door = "minecraft:dark_oak_door[facing=north,half=lower,hinge=left,open=false]";
  }

  floor main {
    y = 0b;
    height = 7b;
    room grand_hall {
      from = (1b, 1b);
      size = (46b, 11b);
      kind = study;
      plinth = stone;
      floor = oak;
      wall = plaster;
      frame = log;
      ceiling = spruce;
      interior {
        dna { arch = japanese; mood = warm_hearth; organic = 0.25; }
        partition grand_screen { style = sliding_shoji; axis = x; at = 6; from = 2; to = 45; doorway_at = 3; doorway_width = 40; }
      }
    }
    facade grand_hall.south {
      door { at = 4b; width = 1b; height = 2b; block = door; hinge = left; frame = log; lintel = beam; }
    }
  }
}
`;
const largeShoji = compileSource('large_shoji_hall.ashfox', LARGE_SLIDE_SRC);
assert.ok(largeShoji.hooks);
const largePartitionSlide = largeShoji.hooks.anchors.find(
  (a) => a.schema === 'std.door_slide' && a.props.target_id === 'grand_screen',
);
assert.ok(largePartitionSlide, 'Expected large sliding partition anchor');
assert.equal(largePartitionSlide.props.travel, 40);

// 4. Authored hooks pass the exact same schema checks and reject invalid units/ranges/fields.
const authoredOk = validateHooksUnit(
  parseHooksSource(
    `ashfox 1
    structure authored_interior {
      anchor slide_1 : std.door_slide { at = (1b, 0b, 1b); facing = south; travel = 2b; target_id = "shoji_1"; }
      anchor light_1 : std.toggle_light { at = (2b, 2b, 2b); color = "#ffaa44"; default_on = false; light_id = "lamp_1"; }
      anchor bench_1 : std.station { at = (3b, 0b, 3b); facing = north; station_kind = "workbench"; }
      anchor hearth_sfx : std.sfx { at = (4b, 1b, 4b); sound = "ambient/hearth_crackle"; cue_kind = "hearth_crackle"; gain_db = -8db; radius = 8; loop = true; }
      anchor seat_1 : std.sit { at = (5b, 0b, 5b); prop_id = "chair_1"; }
      anchor door_r : std.door_hinge { at = (6b, 0b, 6b); side = right; swing_deg = 95deg; pivot_offset = (0.5b, 0b, 0b); target_id = "door_1"; }
      anchor door_plain_pivot : std.door_hinge { at = (7b, 0b, 6b); side = left; pivot_offset = (-0.5, 0, 0); }
    }
    `,
    'authored_interior.ashfox',
  ).unit,
);
assert.equal(authoredOk.ok, true, JSON.stringify(authoredOk.diagnostics));

const authoredBad = validateHooksUnit(
  parseHooksSource(
    `ashfox 1
    structure authored_bad {
      anchor bad_hinge_unit : std.door_hinge { at = (0b, 0b, 0b); swing_deg = 1b; mode = slide; }
      anchor bad_hinge_range : std.door_hinge { at = (1b, 0b, 0b); swing_deg = 5deg; }
      anchor bad_hinge_pivot_deg : std.door_hinge { at = (1b, 0b, 1b); pivot_offset = (90deg, 0deg, 0deg); }
      anchor bad_hinge_pivot_time : std.door_hinge { at = (1b, 0b, 2b); pivot_offset = (1s, 0s, 0s); }
      anchor bad_slide_unit : std.door_slide { at = (2b, 0b, 0b); travel = 90deg; }
      anchor bad_slide_range : std.door_slide { at = (3b, 0b, 0b); travel = 0b; }
      anchor bad_slide_over_max : std.door_slide { at = (3b, 0b, 1b); travel = ${MAX_STRUCTURE_DIM + 1}b; }
      anchor bad_sfx_gain : std.sfx { at = (4b, 0b, 0b); sound = "ambient/chime"; gain_db = -80db; }
    }
    `,
    'authored_bad.ashfox',
  ).unit,
);
assert.equal(authoredBad.ok, false);
const badCodes = new Set(authoredBad.diagnostics.map((d) => d.code));
assert.ok(badCodes.has('hooks.invalid-property-unit'));
assert.ok(badCodes.has('hooks.unknown-property'));
assert.ok(badCodes.has('hooks.out-of-range'));
const pivotUnitDiags = authoredBad.diagnostics.filter(
  (d) => d.code === 'hooks.invalid-property-unit' && d.token === 'pivot_offset',
);
assert.equal(
  pivotUnitDiags.length,
  2,
  'Expected pivot_offset to reject degree and second vector units',
);

// 5. Generated hooks fail closed through the same validator when given invalid ranges.
const makeGridWithHook = (hook: PlayableInteriorHook): StructureGrid => ({
  ...rustic.grid,
  interiors: [
    {
      ...rustic.grid.interiors![0]!,
      playable_meta: {
        ...rustic.grid.interiors![0]!.playable_meta,
        hooks: [hook],
      },
    },
  ],
});

assert.throws(
  () =>
    mergeInteriorHooks(
      makeGridWithHook({
        kind: 'hinge',
        id: 'bad_hinge',
        position: [2, 0, 2],
        facing: 'south',
        pivot: [1.5, 0, 2],
        travel: 1,
        target_id: 'door_0',
      }),
      undefined,
    ),
  /hooks\.out-of-range/,
);

assert.throws(
  () =>
    mergeInteriorHooks(
      makeGridWithHook({
        kind: 'slide',
        id: 'bad_slide',
        position: [2, 0, 2],
        facing: 'south',
        pivot: [2, 0, 2],
        travel: 0,
        target_id: 'slide_0',
      }),
      undefined,
    ),
  /hooks\.out-of-range/,
);

assert.throws(
  () =>
    mergeInteriorHooks(
      makeGridWithHook({
        kind: 'slide',
        id: 'bad_slide_over_max',
        position: [2, 0, 2],
        facing: 'south',
        pivot: [2, 0, 2],
        travel: MAX_STRUCTURE_DIM + 1,
        target_id: 'slide_over',
      }),
      undefined,
    ),
  /hooks\.out-of-range/,
);

// 6. All standard schemas emit valid SDK bindings across Three.js, Unity, and Godot.
const threeBindings = emitThreeHookSchemas(STD_SCHEMAS);
const unityBindings = emitUnityHookSchemas(STD_SCHEMAS).join('\n');
const godotBindings = emitGodotHookSchemas(STD_SCHEMAS).join('\n');

for (const name of ['StdDoorHinge', 'StdDoorSlide', 'StdToggleLight', 'StdStation', 'StdSfx']) {
  assert.ok(threeBindings.includes(`export interface ${name}`), `Three.js missing ${name}`);
  assert.ok(unityBindings.includes(`public sealed class ${name}`), `Unity missing ${name}`);
  assert.ok(godotBindings.includes(`class ${name}:`), `Godot missing ${name}`);
}

// Godot bounded fields use @export_range without a duplicate @export; nullable bounded fields stay Variant.
assert.match(
  godotBindings,
  new RegExp(`@export_range\\(0\\.1, ${MAX_STRUCTURE_DIM}\\)\\n\\s+var travel: float = 1`),
);
assert.match(godotBindings, /@export_range\(15, 180\)\n\s+var swing_deg: float = 90/);
assert.match(godotBindings, /# range: -60\.\.12\n\s+var gain_db: Variant = null/);
assert.match(godotBindings, /@export var locked: bool = false/);
assert.doesNotMatch(
  godotBindings,
  /@export_range\([^)]*\)\n\s*@export\b/,
  'Godot must not emit both @export_range and @export on the same member',
);
assert.doesNotMatch(
  godotBindings,
  /@export_range\([^)]*\)\n\s*var\s+\w+:\s*Variant\b/,
  'Godot must not apply @export_range to nullable Variant members',
);

console.log('inthooks.test.ts passed');
