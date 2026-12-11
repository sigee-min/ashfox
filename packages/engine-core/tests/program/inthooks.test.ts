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
import { mergeInteriorHooks } from '../../src/compiler/structure/interior/hooksBridge';
import type { PlayableInteriorHook } from '../../src/compiler/structure/interior/contract';
import { prepareHookSchemas } from '../../src/sdk/hookSchemaBase';

const rel = (owner: string, spec: string): string =>
  path.posix.normalize(path.posix.join(path.posix.dirname(owner), spec));

const RUSTIC_DOORS_SRC = `ashfox 1
structure rustic_doors {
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
        centerpiece {
          on = center;
          dining_set hero_table { size = (3, 1); seats = 2; }
        }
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
  return compileStructureUnits(file, units, {}, rel);
};

// 1. Every generated interior anchor maps to a registered anchor-compatible std schema.
const rustic = compileSource('rustic_doors.ashfox', RUSTIC_DOORS_SRC);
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
      anchor bad_slide_unit : std.door_slide { at = (2b, 0b, 0b); travel = 90deg; }
      anchor bad_slide_range : std.door_slide { at = (3b, 0b, 0b); travel = 0b; }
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

// 6. All standard schemas (including generated interior schemas) compile cleanly for SDK bindings.
for (const target of ['three', 'unity', 'godot'] as const) {
  const prepared = prepareHookSchemas(target, STD_SCHEMAS);
  assert.equal(prepared.length, STD_SCHEMAS.length);
  const ids = new Set(prepared.map((p) => p.schema.id));
  assert.ok(ids.has('std.door_slide'));
  assert.ok(ids.has('std.toggle_light'));
  assert.ok(ids.has('std.station'));
  assert.ok(ids.has('std.sfx'));
}

console.log('inthooks.test.ts passed');
