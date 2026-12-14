import { testStructureCatalog } from '../support/look';
import { boxProfile } from '../support/interior';
import assert from 'node:assert/strict';
import { parseStructureSource } from '../../src/index';

import { StructureInputError } from '../../src/project/structure/contract';
import {
  BASEBOARD_STYLES,
  CEILING_STYLES,
  FLOOR_PATTERN_STYLES,
  MOLDING_STYLES,
  STYLE_DNA_ARCHES as SOURCE_ARCHES,
  STYLE_DNA_MOODS as SOURCE_MOODS,
  WAINSCOT_STYLES,
} from '../../src/project/structure/interiorDef';
import {
  STYLE_DNA_ARCHES as COMPILER_ARCHES,
  STYLE_DNA_MOODS as COMPILER_MOODS,
  type FramedInteriorRoomOp,
  type InteriorPropSpec,
} from '../../src/compiler/structure/interior/contract';
import { lowerInteriorAstToInput } from '../../src/compiler/structure/interior/lowerAst';
import { transformInteriorOpByFrame } from '../../src/compiler/structure/interior/frameOp';
import { IDENTITY_FRAME } from '../../src/compiler/structure/weather/weathering';

import { compileInteriorProps } from '../../src/compiler/structure/interior/propBatch';
import { resolveInteriorArchitecture } from '../../src/compiler/structure/interior/shell';
import { emitFloorPattern } from '../../src/compiler/structure/interior/shellFloor';
import type { StructureRoomMeta } from '../../src/compiler/structure/contract';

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
  assertSourceRejection('place t { asset = a; mount_on = roof_beam; }', 'mount_on');
  assertSourceRejection('place t { asset = a; style = bogus_arch; }', 'style');
  assertSourceRejection('dna { arch = bogus_dna; }', 'bogus_dna');
  assertSourceRejection('dna { arch = rustic; furn = bogus_furn; }', 'bogus_furn');
  assertSourceRejection('dna { arch = rustic; mood = bogus_mood; }', 'bogus_mood');
};

const testAcceptsAllCanonicalEnumValues = (): void => {
  for (const arch of SOURCE_ARCHES) {
    for (const mood of SOURCE_MOODS) {
      const op = extractInteriorOp(`dna { arch = ${arch}; furn = ${arch}; mood = ${mood}; }`);
      const lowered = lowerInteriorAstToInput(testStructureCatalog, op, ROOM_META, [], 7);
      assert.equal(lowered.roomInput.style_dna.arch, arch);
      assert.equal(lowered.roomInput.style_dna.mood, mood);
    }
  }
  for (const floor_pattern of FLOOR_PATTERN_STYLES) {
    const op = extractInteriorOp(`architecture { floor_pattern = ${floor_pattern}; }`);
    const lowered = lowerInteriorAstToInput(testStructureCatalog, op, ROOM_META, [], 7);
    assert.equal(lowered.roomInput.architecture.floor_pattern, floor_pattern);
  }
  for (const baseboard of BASEBOARD_STYLES) {
    const op = extractInteriorOp(`architecture { baseboard = ${baseboard}; }`);
    const lowered = lowerInteriorAstToInput(testStructureCatalog, op, ROOM_META, [], 7);
    assert.equal(lowered.roomInput.architecture.baseboard, baseboard);
  }
  for (const wainscot of WAINSCOT_STYLES) {
    const op = extractInteriorOp(`architecture { wainscot = ${wainscot}; }`);
    const lowered = lowerInteriorAstToInput(testStructureCatalog, op, ROOM_META, [], 7);
    assert.equal(lowered.roomInput.architecture.wainscot, wainscot);
  }
  for (const molding of MOLDING_STYLES) {
    const op = extractInteriorOp(`architecture { molding = ${molding}; }`);
    const lowered = lowerInteriorAstToInput(testStructureCatalog, op, ROOM_META, [], 7);
    assert.equal(lowered.roomInput.architecture.molding, molding);
  }
  for (const ceiling of CEILING_STYLES) {
    const op = extractInteriorOp(`architecture { ceiling = ${ceiling}; }`);
    const lowered = lowerInteriorAstToInput(testStructureCatalog, op, ROOM_META, [], 7);
    assert.equal(lowered.roomInput.architecture.ceiling, ceiling);
  }
};

const testDefaultsAndNoFloorPatternFallback = (): void => {
  const op = extractInteriorOp('dna { arch = japanese; }');
  const lowered = lowerInteriorAstToInput(testStructureCatalog, op, ROOM_META, [], 7);
  assert.equal(lowered.roomInput.architecture.floor_pattern, 'plank');
  assert.equal(lowered.roomInput.architecture.ceiling, 'beamed');
  const archDefault = resolveInteriorArchitecture(
    testStructureCatalog,
    lowered.roomInput.style_dna,
  );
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
  lowerInteriorAstToInput(testStructureCatalog, extractInteriorOp(body), ROOM_META, [], 7)
    .roomInput;

const testExplicitStudyOrigin = (): void => {
  for (const facing of ['south', 'west', 'north', 'east']) {
    const studyAt = (y: number) =>
      lowerRoom(
        `place study { asset = desk; group = groups.StudyNook; at = (3, ${y}, 3); facing = ${facing}; }`,
      );
    for (const y of [0, 1, 2.25]) {
      const room = studyAt(y);
      assert.deepEqual(room, studyAt(y));
      const anchor = room.props![0]!;
      assert.equal(anchor.arrangement, 'groups.StudyNook');
      assert.equal(anchor.model, 'desk');
      assert.equal(anchor.facing, facing);
      assert.deepEqual(anchor.at, [3, y, 3]);
      assert.equal(anchor.at_explicit, true);
    }
  }
};
const testNestedCompositeOrigins = () => {
  for (const [volume, surfaceY] of [
    ['platform zone { from = (2, 2); size = (3, 2); height = 0.25b;', 1.25],
    ['sunken zone { from = (2, 2); size = (3, 2); height = 0.25b;', 0.75],
    ['mezzanine zone { on = north; depth = 2; y_offset = 2;', 3],
  ] as const) {
    const bar = (at: string) =>
      lowerRoom(
        `${volume} place bar { asset = counter; group = groups.BarSeating; facing = south; ${at} } }`,
      ).props![0]!;
    assert.equal(bar('').at[1], surfaceY);
    assert.equal(bar('').zone_id, 'zone');
    const explicit = bar('at = (2, 2.25, 2);');
    assert.deepEqual(explicit.at, [2, 2.25, 2]);
    assert.equal(explicit.zone_id, 'zone');
    assert.equal(explicit.arrangement, 'groups.BarSeating');
  }
};
const testAnchoredCompositeOrigins = () => {
  for (const kind of ['centerpiece', 'corner'])
    assertSourceRejection(kind + ' { on = north; }', kind);
  const group = (at: string) =>
    lowerRoom(
      `wall_line { on = north; place study { asset = desk; group = groups.StudyNook; ${at} } }`,
    ).props![0]!;
  assert.equal(group('').at[1], 1);
  assert.equal(group('').arrangement, 'groups.StudyNook');
  assert.deepEqual(group('at = (3, 2.25, 3);').at, [3, 2.25, 3]);
};

const testEveryAuthoredPropReachesConcreteGeometry = (): void => {
  for (const kind of [
    'table',
    'counter',
    'chair',
    'bench',
    'sofa',
    'dining_set',
    'mount',
    'painting',
    'custom_prop',
    'pendant',
    'chandelier',
    'fireplace',
    'cooking_stove',
    'swivel_chair',
    'stool',
    'cushion',
    'woodpile',
    'nightstand',
    'l_counter',
    'low_table',
    'barrel_rack',
    'display_case',
    'holo_screen',
    'rug',
    'cabinet',
    'wardrobe',
    'bed',
    'wall_shelf',
    'terminal',
    'console_terminal',
    'shelving',
    'pot_rack',
    'tool_rack',
    'loom',
    'washstand',
    'anvil',
    'quench_trough',
    'linen_basket',
    'grain_sacks',
    'spice_shelf',
  ])
    assertSourceRejection(kind + ' retired { asset = plaque; }', kind);
  const prop = lowerRoom('place sample { asset = seat; facing = east; }').props![0]!;
  assert.equal(prop.model, 'seat');
  assert.equal(prop.facing, 'east');
  assert.ok(!('kind' in prop));
};
const testConcreteGeometryBoundaries = (): void => {
  const shelf: InteriorPropSpec = {
    id: 'shelf',
    asset_alias: 'shelf',
    profile: boxProfile(2, 28 / 16),
    size: [2, 1],
    at: [2, 1, 3],
    facing: 'north',
  };
  const floor = compileInteriorProps([shelf]);
  assert.equal(floor.surface_poses.get(shelf.id)?.surface_y_16, 44);
  const wall = compileInteriorProps([
    { ...shelf, profile: { ...boxProfile(2, 7 / 16), mount: 'wall' }, mount_on: 'wall' },
  ]);
  assert.equal(wall.surface_poses.get(shelf.id)?.surface_y_16, 23);
  assert.equal(wall.custom_mounts[0]!.mount_on, 'wall');
  assert.throws(
    () => compileInteriorProps([shelf, { id: 'invalid', at: shelf.at, facing: shelf.facing }]),
    /Unresolved asset invalid/,
  );
};
const testSharedJoinGroup = (): void => {
  const base: InteriorPropSpec = {
    id: 't1',
    asset_alias: 'work',
    material: 'metal',
    profile: { ...boxProfile(), join: 'run' },
    at: [2, 1, 2],
    size: [1, 1],
    facing: 'north',
  };
  const next: InteriorPropSpec = { ...base, id: 't2', at: [3, 1, 2] };
  const joined = compileInteriorProps([base, next]).custom_mounts;
  const unjoined = compileInteriorProps([
    base,
    { ...next, profile: { ...next.profile!, join: 'none' } },
  ]).custom_mounts;
  assert.equal(joined[0]!.joins?.right, true);
  assert.equal(joined[1]!.joins?.left, true);
  assert.deepEqual(
    unjoined,
    joined.map(({ joins, ...mount }) => mount),
  );
};
testCanonicalSourceAndCompilerIdentity();
testRejectsUnknownArchitectureAndMountEnums();
testAcceptsAllCanonicalEnumValues();
testDefaultsAndNoFloorPatternFallback();
testExplicitStudyOrigin();
testNestedCompositeOrigins();
testAnchoredCompositeOrigins();
testEveryAuthoredPropReachesConcreteGeometry();

testConcreteGeometryBoundaries();
testSharedJoinGroup();
