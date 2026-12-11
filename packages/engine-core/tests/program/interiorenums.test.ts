import assert from 'node:assert/strict';
import { parseStructureSource } from '../../src/index';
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
  type InteriorRoomOp,
} from '../../src/project/structure/interiorDef';
import {
  STYLE_DNA_ARCHES as COMPILER_ARCHES,
  STYLE_DNA_MOODS as COMPILER_MOODS,
} from '../../src/compiler/structure/interior/contract';
import { lowerInteriorAstToInput } from '../../src/compiler/structure/interior/lowerAst';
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
  from: [1, 0, 1],
  to: [7, 5, 7],
  enclosed: true,
  acousticSpace: 'timber_room',
};

const extractInteriorOp = (body: string): InteriorRoomOp => {
  const unit = parseStructureSource(wrapInterior(body), 'enum_room.ashfox');
  const floorOp = unit.ops.find((op) => op.op === 'floor');
  assert.ok(floorOp && floorOp.op === 'floor');
  const roomOp = floorOp.ops.find((op) => op.op === 'room');
  assert.ok(roomOp && roomOp.op === 'room' && roomOp.interior);
  return roomOp.interior;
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

testCanonicalSourceAndCompilerIdentity();
testRejectsUnknownArchitectureAndMountEnums();
testAcceptsAllCanonicalEnumValues();
testDefaultsAndNoFloorPatternFallback();
