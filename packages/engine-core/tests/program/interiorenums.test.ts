import assert from 'node:assert/strict';
import { parseStructureSource } from '../../src/index';
import { PROP_KINDS } from '../../src/project/structure/interiorProps';
import { StructureInputError } from '../../src/project/structure/contract';
import {
  BASEBOARD_STYLES,
  CEILING_STYLES,
  FLOOR_PATTERN_STYLES,
  MOLDING_STYLES,
  MOUNT_SURFACES,
  STYLE_DNA_ARCHES as SOURCE_ARCHES,
  STYLE_DNA_MOODS as SOURCE_MOODS,
  WAINSCOT_STYLES,
} from '../../src/project/structure/interiorDef';
import {
  STYLE_DNA_ARCHES as COMPILER_ARCHES,
  STYLE_DNA_MOODS as COMPILER_MOODS,
  SUBVOXEL_UNITS_PER_BLOCK,
  type FramedInteriorRoomOp,
  type InteriorPropKind,
  type InteriorPropSpec,
  type StyleDna,
} from '../../src/compiler/structure/interior/contract';
import { lowerInteriorAstToInput } from '../../src/compiler/structure/interior/lowerAst';
import { transformInteriorOpByFrame } from '../../src/compiler/structure/interior/frameOp';
import { IDENTITY_FRAME } from '../../src/compiler/structure/weather/weathering';
import { compileInteriorProp } from '../../src/compiler/structure/interior/props';
import { compileInteriorProps } from '../../src/compiler/structure/interior/propBatch';
import { resolveInteriorArchitecture } from '../../src/compiler/structure/interior/shell';
import { emitFloorPattern } from '../../src/compiler/structure/interior/shellFloor';
import type { StructureRoomMeta } from '../../src/compiler/structure/contract';
import { solveRoom } from '../support/interior';

const wrapInterior = (body: string): string =>
  [
    'ashfox 1 structure enum_room {',
    '  size = (9b, 7b, 9b);',
    '  floor f {',
    '    y = 0b;',
    '    height = 5b;',
    '    room r {',
    '      from = (1b, 1b);',
    '      size = (7b, 7b);',
    '      kind = living;',
    '      interior {',
    body,
    '      }',
    '    }',
    '  }',
    '}',
  ].join('\n');

const ROOM_META: StructureRoomMeta = {
  name: 'r',
  kind: 'living',
  program: { tags: [], slots: [], finish: { floor_pattern: 'plank', ceiling: 'beamed' } },
  from: [1, 0, 1],
  to: [7, 5, 7],
  enclosed: true,
  acousticSpace: 'timber_room',
};

const extractInteriorOp = (body: string): FramedInteriorRoomOp => {
  const unit = parseStructureSource(wrapInterior(body), 'enum_room.ashfox');
  const floorOp = unit.ops.find((op) => op.op === 'floor');
  assert.ok(floorOp && floorOp.op === 'floor');
  const roomOp = floorOp.ops.find((op) => op.op === 'room');
  assert.ok(roomOp && roomOp.op === 'room' && roomOp.interior);
  return transformInteriorOpByFrame(roomOp.interior, IDENTITY_FRAME, ROOM_META);
};

const assertSourceRejection = (body: string, expectedToken: string): void => {
  assert.throws(
    () => parseStructureSource(wrapInterior(body), 'enum_room.ashfox'),
    (err: unknown) => {
      assert.ok(err instanceof StructureInputError);
      assert.equal(err.detail.file, 'enum_room.ashfox');
      assert.ok((err.detail.span?.start.line ?? 0) >= 1);
      assert.ok(err.message.includes(expectedToken));
      return true;
    },
  );
};

const testCanonicalSourceAndCompilerIdentity = (): void => {
  assert.equal(COMPILER_ARCHES, SOURCE_ARCHES);
  assert.equal(COMPILER_MOODS, SOURCE_MOODS);
};

const testRejectsUnknownArchitectureAndMountEnums = (): void => {
  assertSourceRejection('architecture { floor_pattern = bogus_slab; }', 'bogus_slab');
  assertSourceRejection('architecture { baseboard = bogus_base; }', 'bogus_base');
  assertSourceRejection('architecture { wainscot = bogus_wainscot; }', 'bogus_wainscot');
  assertSourceRejection('architecture { molding = bogus_molding; }', 'bogus_molding');
  assertSourceRejection('architecture { ceiling = bogus_ceiling; }', 'bogus_ceiling');
  assertSourceRejection('platform p { size = (2, 2); floor_pattern = bogus_plat; }', 'bogus_plat');
  assertSourceRejection('sunken s { size = (2, 2); floor_pattern = bogus_sunk; }', 'bogus_sunk');
  assertSourceRejection('table t { mount_on = roof_beam; }', 'roof_beam');
  assertSourceRejection('table t { style = bogus_arch; }', 'bogus_arch');
  assertSourceRejection('dna { arch = bogus_dna; }', 'bogus_dna');
  assertSourceRejection('dna { arch = rustic; furn = bogus_furn; }', 'bogus_furn');
  assertSourceRejection('dna { arch = rustic; mood = bogus_mood; }', 'bogus_mood');
};

const testAcceptsAllCanonicalEnumValues = (): void => {
  for (const arch of SOURCE_ARCHES) {
    for (const mood of SOURCE_MOODS) {
      const op = extractInteriorOp(`dna { arch = ${arch}; furn = ${arch}; mood = ${mood}; }`);
      const lowered = lowerInteriorAstToInput(op, ROOM_META, [], 7);
      assert.equal(lowered.roomInput.style_dna.arch, arch);
      assert.equal(lowered.roomInput.style_dna.mood, mood);
    }
  }
  for (const floor_pattern of FLOOR_PATTERN_STYLES) {
    const op = extractInteriorOp(`architecture { floor_pattern = ${floor_pattern}; }`);
    const lowered = lowerInteriorAstToInput(op, ROOM_META, [], 7);
    assert.equal(lowered.roomInput.architecture.floor_pattern, floor_pattern);
  }
  for (const baseboard of BASEBOARD_STYLES) {
    const op = extractInteriorOp(`architecture { baseboard = ${baseboard}; }`);
    const lowered = lowerInteriorAstToInput(op, ROOM_META, [], 7);
    assert.equal(lowered.roomInput.architecture.baseboard, baseboard);
  }
  for (const wainscot of WAINSCOT_STYLES) {
    const op = extractInteriorOp(`architecture { wainscot = ${wainscot}; }`);
    const lowered = lowerInteriorAstToInput(op, ROOM_META, [], 7);
    assert.equal(lowered.roomInput.architecture.wainscot, wainscot);
  }
  for (const molding of MOLDING_STYLES) {
    const op = extractInteriorOp(`architecture { molding = ${molding}; }`);
    const lowered = lowerInteriorAstToInput(op, ROOM_META, [], 7);
    assert.equal(lowered.roomInput.architecture.molding, molding);
  }
  for (const ceiling of CEILING_STYLES) {
    const op = extractInteriorOp(`architecture { ceiling = ${ceiling}; }`);
    const lowered = lowerInteriorAstToInput(op, ROOM_META, [], 7);
    assert.equal(lowered.roomInput.architecture.ceiling, ceiling);
  }
  for (const mount_on of MOUNT_SURFACES) {
    const op = extractInteriorOp(`table t { mount_on = ${mount_on}; }`);
    const lowered = lowerInteriorAstToInput(op, ROOM_META, [], 7);
    assert.equal(lowered.roomInput.props?.[0]?.mount_on, mount_on);
  }
};

const testDefaultsAndNoFloorPatternFallback = (): void => {
  const op = extractInteriorOp('dna { arch = japanese; }');
  const lowered = lowerInteriorAstToInput(op, ROOM_META, [], 7);
  assert.equal(lowered.roomInput.architecture.floor_pattern, 'plank');
  assert.equal(lowered.roomInput.architecture.ceiling, 'beamed');
  const archDefault = resolveInteriorArchitecture(lowered.roomInput.style_dna);
  assert.equal(archDefault.floor_pattern, 'tatami');
  assert.equal(archDefault.ceiling, 'slatted');

  const tiles = [
    'oak_planks',
    'spruce_planks',
    'timber_trim',
    'plaster_cream',
    'stone_bricks',
    'dark_oak_planks',
  ] as const;
  const stoneBoxes = emitFloorPattern([1, 0, 1], [3, 4, 3], 'stone_slab', tiles, new Set());
  assert.ok(
    stoneBoxes.length > 0 && stoneBoxes.every((b) => b.semantic_tag === 'floor_stone_slab'),
  );
  assert.throws(
    () =>
      Reflect.apply(emitFloorPattern, null, [
        [1, 0, 1],
        [3, 4, 3],
        'unknown_floor',
        tiles,
        new Set(),
      ]),
    /Unknown interior floor_pattern: unknown_floor/,
  );
};

const lowerRoom = (body: string) =>
  lowerInteriorAstToInput(extractInteriorOp(body), ROOM_META, [], 7).roomInput;

const testExplicitStudyOrigin = (): void => {
  for (const facing of ['south', 'west', 'north', 'east']) {
    const studyAt = (y: number) =>
      lowerRoom(`study_nook study { at = (3, ${y}, 3); facing = ${facing}; }`);
    const base = studyAt(1);
    assert.deepEqual(
      base.props?.map((p) => p.id),
      ['study:desk', 'study:chair'],
    );
    assert.equal(base.stories?.length, 1);
    assert.equal(base.stories?.[0]?.on_target, 'study:desk');
    for (const y of [0, 2.25]) {
      const room = studyAt(y);
      assert.deepEqual(
        room.props,
        base.props?.map((p) => ({
          ...p,
          at: [p.at[0], y, p.at[2]],
        })),
      );
      assert.deepEqual(
        room.stories,
        base.stories?.map((story) => ({
          ...story,
          surface_y_16: story.surface_y_16 + (y - 1) * SUBVOXEL_UNITS_PER_BLOCK,
        })),
      );
      assert.deepEqual(room, studyAt(y), 'Expansion must be deterministic');
    }

    assert.throws(() => solveRoom(studyAt(2.25)), /prop study:desk conflicts with real grid/);
    const supportedY = 1.25;
    const elevated = solveRoom(
      lowerRoom(
        `platform stage { from = (2, 2); size = (5, 5); height = 0.25b; }
      study_nook study { at = (3, ${supportedY}, 3); facing = ${facing}; }`,
      ),
    );
    assert.equal(elevated.placed_props.length, 2);
    for (const prop of elevated.placed_props) {
      assert.equal(prop.original_at[1], supportedY);
      assert.equal(prop.resolved_at[1], supportedY);
      const memberBoxes = elevated.boxes.filter((b) => b.id.startsWith(`${prop.id}:`));
      assert.ok(memberBoxes.length > 0);
      assert.equal(
        Math.min(...memberBoxes.map((b) => b.from_16[1])),
        supportedY * SUBVOXEL_UNITS_PER_BLOCK,
      );
    }
    const desk = elevated.placed_props.find((p) => p.id === 'study:desk');
    assert.ok(desk);
    const storySurface = supportedY * SUBVOXEL_UNITS_PER_BLOCK + 16;
    assert.equal(desk.surface_y_16, storySurface);
    assert.equal(elevated.resolved_room.stories?.[0]?.surface_y_16, storySurface);
    const storyBoxes = elevated.boxes.filter((b) => b.semantic_tag === 'story:scholar_study');
    assert.ok(storyBoxes.length > 0);
    assert.equal(Math.min(...storyBoxes.map((b) => b.from_16[1])), storySurface);
  }
};

const testNestedCompositeOrigins = (): void => {
  // Explicit placement is absolute, not an offset from the containing surface.
  for (const [volume, surfaceY, anchorX] of [
    ['platform zone { from = (2, 2); size = (3, 2); height = 0.25b;', 1.25, 2],
    ['sunken zone { from = (2, 2); size = (3, 2); height = 0.25b;', 0.75, 2],
    ['mezzanine zone { on = north; depth = 2; y_offset = 2;', 3, 3],
  ] as const) {
    const bar = (at: string) =>
      lowerRoom(`${volume} tavern_bar bar { length = 3; facing = south; ${at} } }`);
    const fallback = bar('');
    const explicit = bar('at = (2, 2.25, 2);');
    for (const [room, y, x] of [
      [fallback, surfaceY, anchorX],
      [explicit, 2.25, 2],
    ] as const) {
      assert.deepEqual(
        room.props?.map((p) => p.id),
        ['bar:rear_shelf', 'bar:bar_counter', 'bar:stool_0', 'bar:stool_1'],
      );
      for (const prop of room.props ?? []) {
        assert.equal(prop.zone_id, 'zone');
        assert.equal(prop.at[1], prop.id === 'bar:rear_shelf' ? y + 1.3 : y);
      }
      assert.deepEqual(
        room.props?.map((p) => [p.at[0], p.at[2]]),
        [
          [x, 2],
          [x, 2],
          [x, 3],
          [x + 2, 3],
        ],
      );
      assert.equal(room.props?.[0]?.mount_on, 'wall');
      assert.equal(room.stories?.[0]?.on_target, 'bar:bar_counter');
      assert.equal(room.stories?.[0]?.surface_y_16, y * SUBVOXEL_UNITS_PER_BLOCK + 14);
    }
  }
};

const testAnchoredCompositeOrigins = (): void => {
  for (const kind of ['wall_line', 'centerpiece', 'corner']) {
    const group = (at: string) => lowerRoom(`${kind} { on = north; study_nook study { ${at} } }`);
    assert.deepEqual(
      group('').props?.map((p) => p.at[1]),
      [1, 1],
    );
    const explicit = group('at = (3, 2.25, 3);');
    assert.deepEqual(
      explicit.props?.map((p) => p.at),
      [
        [3, 2.25, 3],
        [3, 2.25, 4],
      ],
    );
    assert.equal(explicit.stories?.[0]?.surface_y_16, 52);
  }
};

const PROP_DNA: StyleDna = {
  arch: 'rustic',
  furn: 'rustic',
  mood: 'warm_hearth',
  organic: 0,
};

const COMPOSITE_CASES = ['hearth_lounge', 'study_nook', 'tavern_bar', 'bedroom_suite'] as const;

const testEveryAuthoredPropReachesConcreteGeometry = (): void => {
  for (const kind of PROP_KINDS) {
    const op = extractInteriorOp(`${kind} test_prop { facing = east; }`);
    const { roomInput } = lowerInteriorAstToInput(op, ROOM_META, [], 7);
    const props = roomInput.props ?? [];
    const composite = COMPOSITE_CASES.some((candidate) => candidate === kind);
    if (composite) {
      assert.ok(props.length >= 2, kind);
      assert.ok(props.every((prop) => prop.group_id === 'test_prop' && prop.kind !== kind));
    } else {
      assert.equal(props.length, 1, kind);
      const expectedKind = kind === 'mount' || kind === 'painting' ? 'custom_prop' : kind;
      assert.equal(props[0]?.kind, expectedKind);
    }
    const compiled = compileInteriorProps(props, roomInput.style_dna, 7);
    if (props[0]?.kind === 'custom_prop') {
      assert.equal(compiled.boxes.length, 0);
      assert.equal(compiled.custom_mounts.length, 1);
    } else assert.ok(compiled.boxes.length > 0, kind);
    assert.equal(compiled.surface_y_map.size, props.length);
    assert.deepEqual(compiled, compileInteriorProps(props, roomInput.style_dna, 7));
  }
};

type CraftCase = readonly [InteriorPropKind, string, number, number, boolean?];

const CRAFT_CASES: readonly CraftCase[] = [
  ['cooking_stove', 'hearth_base', 15, 15.2],
  ['pot_rack', 'chain_l', 9, 12, true],
  ['washstand', 'leg_fl', 12, 12.6],
  ['loom', 'foot_l', 11, 26.6],
  ['woodpile', 'cradle_l', 9, 9.4],
  ['grain_sacks', 'sack_a_base', 7, 10.2],
  ['linen_basket', 'basket_base', 9, 10.2],
  ['spice_shelf', 'back_board', 8, 6.6, true],
  ['tool_rack', 'rail_hi', 9, 18.4, true],
  ['quench_trough', 'base', 8, 11.2],
  ['anvil', 'stump', 8, 15],
  ['bench', 'leg_l', 5, 8.6],
];

const testCraftGeometryAndMetadata = (): void => {
  for (const [kind, firstTag, count, height, tagAll] of CRAFT_CASES) {
    for (const width of [1, 2]) {
      const spec: InteriorPropSpec = {
        id: kind,
        kind,
        at: [2, 1, 3],
        size: [width, 1],
        facing: 'north',
      };
      const north = compileInteriorProp(spec, PROP_DNA, 17);
      const east = compileInteriorProp({ ...spec, facing: 'east' }, PROP_DNA, 17);
      assert.equal(north.boxes.length, count, kind);
      assert.equal(north.boxes[0]?.id, `${kind}:${firstTag}:0`);
      assert.equal(north.surface_y_16, 16 + height);
      assert.equal(
        north.boxes.every((box) => box.semantic_tag === kind),
        tagAll === true,
      );
      assert.deepEqual(
        east.boxes.map((box) => box.id),
        north.boxes.map((box) => box.id),
      );
      const a = north.boxes[0];
      const b = east.boxes[0];
      assert.ok(a && b, kind);
      assert.ok(Math.abs(b.from_16[0] - (32 + 16 - (a.to_16[2] - 48))) < 1e-9, kind);
      assert.ok(Math.abs(b.to_16[2] - (48 + a.to_16[0] - 32)) < 1e-9, kind);
      assert.equal(east.surface_y_16, north.surface_y_16);
    }
  }
};

const testConcreteGeometryBoundaries = (): void => {
  const shelf: InteriorPropSpec = { id: 'shelf', kind: 'shelving', at: [2, 1, 3], facing: 'north' };
  assert.equal(compileInteriorProp(shelf, PROP_DNA, 7).surface_y_16, 44);
  const wall = compileInteriorProp({ ...shelf, mount_on: 'wall' }, PROP_DNA, 7);
  assert.equal(wall.surface_y_16, 17.5);
  assert.equal(wall.boxes[0]?.id, 'shelf:plank:0');
  const wallShelf = compileInteriorProp({ ...shelf, kind: 'wall_shelf' }, PROP_DNA, 7);
  assert.equal(wallShelf.surface_y_16, 17.5);
  for (const kind of [...COMPOSITE_CASES, 'unknown_prop', '__proto__', 'constructor', 'toString']) {
    const invalid = { ...shelf, kind };
    const expected = { message: `Unknown concrete interior prop: ${kind}` };
    assert.throws(() => Reflect.apply(compileInteriorProp, null, [invalid, PROP_DNA, 7]), expected);
    assert.throws(
      () => Reflect.apply(compileInteriorProps, null, [[shelf, invalid], PROP_DNA, 7]),
      expected,
    );
  }
};

const testSharedJoinGroup = (): void => {
  const terminal: InteriorPropSpec = {
    id: 't1',
    kind: 'terminal',
    at: [2, 1, 2],
    size: [1, 1],
    facing: 'north',
  };
  const console: InteriorPropSpec = {
    ...terminal,
    id: 't2',
    kind: 'console_terminal',
    at: [3, 1, 2],
  };
  const joined = compileInteriorProps([terminal, console], PROP_DNA, 7);
  const unjoined = compileInteriorProps([terminal, { ...console, auto_join: false }], PROP_DNA, 7);
  const byId = (id: string) => (box: { readonly id: string }) => box.id === id;
  const right = byId('t1:pedestal_r:1');
  const left = byId('t2:pedestal_l:0');
  assert.equal(joined.boxes.find(right)?.to_16[0], 47.4);
  assert.equal(unjoined.boxes.find(right)?.to_16[0], 46.4);
  assert.equal(joined.boxes.find(left)?.from_16[0], 48.6);
  assert.equal(unjoined.boxes.find(left)?.from_16[0], 49.6);
};
const testSeatSurfaces = (): void => {
  const cases = [
    ['chair', 'rustic', undefined, 'seat_pad', 8.9],
    ['swivel_chair', 'scifi', undefined, 'seat', 9],
    ['sofa', 'gothic', undefined, 'seat_cushion', 9.2],
    ['sofa', 'rustic', 'gothic', 'seat_cushion', 9.2],
    ['sofa', 'gothic', 'modern', 'cushion_l', 8.5],
    ['stool', 'rustic', undefined, 'seat_pad', 11.4],
    ['cushion', 'japanese', undefined, 'tuft', 2.8],
    ['bench', 'rustic', undefined, 'seat', 8.6],
  ] as const;
  for (const [kind, furn, style_override, part, height] of cases) {
    const spec: InteriorPropSpec = {
      id: 'seat',
      kind,
      at: [3, 2.25, 5],
      facing: 'east',
      size: [2, 1],
      rotation_deg: 23,
      style_override,
    };
    const result = compileInteriorProps([spec], { ...PROP_DNA, furn }, 17);
    const box = result.boxes.find((entry) => entry.semantic_tag === `prop:${part}`);
    const hook = result.hooks.find((entry) => entry.kind === 'sit');
    assert.ok(box && hook, `${kind}/${style_override ?? furn}`);
    assert.equal(hook.seat_height_16, height);
    assert.equal(box.to_16[1], 36 + height);
    assert.equal(result.surface_y_map.get(spec.id), box.to_16[1]);
    assert.equal(result.surface_poses.get(spec.id)?.surface_y_16, box.to_16[1]);
  }
};

const testDiningSeatSurfaces = (): void => {
  const dining = compileInteriorProp(
    { id: 'dine', kind: 'dining_set', at: [4, 2.25, 4], size: [3, 1], facing: 'west' },
    { ...PROP_DNA, organic: 0.8 },
    404,
  );
  const seats = dining.hooks.filter((hook) => hook.kind === 'sit');
  assert.equal(seats.length, 6);
  for (const hook of seats) {
    const pad = dining.boxes.find((box) => box.id.startsWith(`${hook.prop_id}:seat_pad:`));
    assert.equal(hook.seat_height_16, 8.9);
    assert.equal(pad?.to_16[1], 36 + hook.seat_height_16);
  }
  assert.equal(dining.surface_y_16, 52);
};

const testLoweredStorySeatSurface = (): void => {
  const room = lowerRoom(
    'sofa pew { at = (3, 2, 3); style = gothic; } story tea_ceremony { on = pew; }',
  );
  assert.equal(room.stories?.[0]?.surface_y_16, 32 + 9.2);
};

testSeatSurfaces();
testDiningSeatSurfaces();
testLoweredStorySeatSurface();
testCanonicalSourceAndCompilerIdentity();
testRejectsUnknownArchitectureAndMountEnums();
testAcceptsAllCanonicalEnumValues();
testDefaultsAndNoFloorPatternFallback();
testExplicitStudyOrigin();
testNestedCompositeOrigins();
testAnchoredCompositeOrigins();
testEveryAuthoredPropReachesConcreteGeometry();
testCraftGeometryAndMetadata();
testConcreteGeometryBoundaries();
testSharedJoinGroup();
