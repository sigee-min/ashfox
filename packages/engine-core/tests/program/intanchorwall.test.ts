import assert from 'node:assert/strict';
import type { StructureRoomMeta } from '../../src/compiler/structure/contract';
import { OPPOSITE } from '../../src/compiler/structure/gridQuery';
import type {
  InteriorOpeningSpan,
  InteriorPropSpec,
  InteriorRoomInput,
  InteriorVolumeSpec,
} from '../../src/compiler/structure/interior/contract';
import { transformInteriorOpByFrame } from '../../src/compiler/structure/interior/frameOp';
import { expandCompositeGrouping } from '../../src/compiler/structure/interior/groupings';
import { lowerVolumeAst } from '../../src/compiler/structure/interior/lowerItems';
import { convertPropAst, wallLineStep } from '../../src/compiler/structure/interior/lowerProps';
import { emitOpeningMillwork } from '../../src/compiler/structure/interior/openingMill';
import { emitWallDecor } from '../../src/compiler/structure/interior/shellDecor';
import {
  collectUnreservedWallRuns,
  isWallCellReserved,
  isWallSpanUnreserved,
  roomWallCoords,
  wallCellKey,
  type TileTuple,
} from '../../src/compiler/structure/interior/shellTrim';
import { packCellKey } from '../../src/compiler/structure/tiles/voxelKey';
import type { CardinalFacing } from '../../src/project/structure/contract';
import type {
  InteriorAnchor,
  InteriorPropAst,
  InteriorRoomOp,
  InteriorStoryAst,
} from '../../src/project/structure/interiorDef';

const EXPECTED_ANCHOR_FACING: Readonly<Record<InteriorAnchor, CardinalFacing>> = {
  north: 'south',
  nw: 'south',
  ne: 'south',
  south: 'north',
  sw: 'north',
  se: 'north',
  west: 'east',
  east: 'west',
  center: 'south',
};

const ALL_ANCHORS = Object.keys(EXPECTED_ANCHOR_FACING) as readonly InteriorAnchor[];

const ROOM_META: StructureRoomMeta = {
  name: 'hall',
  kind: 'hall',
  acousticSpace: 'timber_room',
  from: [0, 0, 0],
  to: [10, 5, 10],
  enclosed: true,
};

const TILE_TUPLE: TileTuple = ['oak', 'spruce', 'dark_oak', 'plaster', 'stone', 'stone_brick'];

const testLowerPropsAndGroupingAnchors = (): void => {
  for (const anchor of ALL_ANCHORS) {
    const expected = EXPECTED_ANCHOR_FACING[anchor];
    const propAst: InteriorPropAst = { id: `p_${anchor}`, kind: 'table', on: anchor };
    const lowered = convertPropAst(propAst, ROOM_META, 'center', 1);
    assert.ok(lowered);
    assert.equal(lowered.facing, expected, `convertPropAst implicit facing for ${anchor}`);

    const explicit: CardinalFacing = OPPOSITE[expected];
    const overridden = convertPropAst({ ...propAst, facing: explicit }, ROOM_META, 'center', 1);
    assert.ok(overridden);
    assert.equal(overridden.facing, explicit, `convertPropAst explicit facing for ${anchor}`);

    const step = wallLineStep({ id: `wl_${anchor}`, kind: 'bench' }, ROOM_META, anchor, 2, 1);
    assert.equal(step.facing, expected, `wallLineStep implicit facing for ${anchor}`);

    const groupAst: InteriorPropAst = { id: `g_${anchor}`, kind: 'study_nook', on: anchor };
    const expanded = expandCompositeGrouping(groupAst, ROOM_META, 'center', 1, 'rustic');
    assert.equal(
      expanded.stories[0]?.facing,
      expected,
      `expandCompositeGrouping implicit facing for ${anchor}`,
    );
  }
};

const testFrameAnchorFallback = (): void => {
  const rot90 = { rotate: 90 as const, mirrorX: false, offset: [0, 0, 0] as const };
  const rotatedWall: Readonly<Record<CardinalFacing, CardinalFacing>> = {
    north: 'east',
    east: 'south',
    south: 'west',
    west: 'north',
  };
  for (const anchor of ALL_ANCHORS) {
    const expectedFacing = EXPECTED_ANCHOR_FACING[anchor];
    const expectedFallbackWall = OPPOSITE[expectedFacing];
    const roomOp: InteriorRoomOp = {
      op: 'interior',
      room: 'hall',
      dna: { arch: 'rustic' },
      volumes: [
        {
          kind: 'platform',
          id: `plat_${anchor}`,
          on: anchor,
          height_16: 4,
          nested: [
            {
              item: 'alcove',
              spec: { kind: 'alcove', id: `alc_${anchor}`, alcove_kind: 'display' },
            },
          ],
        },
      ],
      props: [{ id: `fp_${anchor}`, kind: 'table', on: anchor, at: [3, 1, 3] }],
      groups: [],
      draperies: [],
      stories: [],
    };
    const framed = transformInteriorOpByFrame(roomOp, rot90, ROOM_META);
    const alc = framed.volumes[0]?.kind === 'platform' ? framed.volumes[0].nested[0] : undefined;
    assert.ok(alc && alc.item === 'alcove');
    assert.equal(
      alc.spec.wall,
      rotatedWall[expectedFallbackWall],
      `frameOp alcove wall for ${anchor}`,
    );
    assert.equal(
      framed.props[0]?.facing,
      rotatedWall[expectedFacing],
      `frameOp rotated prop facing for ${anchor}`,
    );
  }
};

const testLowerItemsAnchorFallback = (): void => {
  for (const anchor of ALL_ANCHORS) {
    const expectedFallbackWall = OPPOSITE[EXPECTED_ANCHOR_FACING[anchor]];
    const volumes: InteriorVolumeSpec[] = [];
    const props: InteriorPropSpec[] = [];
    const stories: InteriorStoryAst[] = [];
    lowerVolumeAst(
      {
        kind: 'platform',
        id: `lp_${anchor}`,
        on: anchor,
        height_16: 4,
        edge_plan: { step: 'south', rail: 'south' },
        nested: [
          { item: 'alcove', spec: { kind: 'alcove', id: `la_${anchor}`, alcove_kind: 'display' } },
        ],
      },
      ROOM_META,
      volumes,
      props,
      stories,
    );
    const loweredAlc = volumes.find((v) => v.kind === 'alcove');
    assert.ok(loweredAlc && loweredAlc.kind === 'alcove');
    assert.equal(loweredAlc.wall, expectedFallbackWall, `lowerItems alcove wall for ${anchor}`);
  }
};

const testWallCellKeysAllFourWalls = (): void => {
  const walls = roomWallCoords([-5, 0, 3], [12, 5, 13]);
  assert.deepEqual(
    walls.map(({ wall }) => wall),
    ['north', 'south', 'west', 'east'],
  );
  const expectedFixed: Readonly<Record<CardinalFacing, number>> = {
    north: 4,
    south: 12,
    west: -4,
    east: 11,
  };
  for (const wc of walls) {
    const f = expectedFixed[wc.wall];
    for (const u of [wc.uMin, Math.floor((wc.uMin + wc.uMax) / 2), wc.uMax]) {
      const expectedKey =
        wc.wall === 'north' || wc.wall === 'south' ? packCellKey(u, f) : packCellKey(f, u);
      assert.equal(wallCellKey(wc, u), expectedKey, `wallCellKey ${wc.wall} u=${u}`);
      const skip = new Set([expectedKey]);
      assert.equal(isWallCellReserved(wc, u, skip), true);
      assert.equal(isWallCellReserved(wc, u + 1, skip), false);
      const edge = u * 16;
      assert.equal(isWallSpanUnreserved(wc, edge - 1, edge, skip), true);
      assert.equal(isWallSpanUnreserved(wc, edge - 1, edge + 1, skip), false);
      assert.equal(isWallSpanUnreserved(wc, edge, edge + 16, skip), false);
      assert.equal(isWallSpanUnreserved(wc, edge + 16, edge + 17, skip), true);
    }
    const mid = Math.floor((wc.uMin + wc.uMax) / 2);
    const runs = collectUnreservedWallRuns(wc, wc.uMin, wc.uMax, new Set([wallCellKey(wc, mid)]));
    assert.deepEqual(runs, [
      [wc.uMin, mid - 1],
      [mid + 1, wc.uMax],
    ]);
  }
};

const testOpeningMillAndWallDecorShareWallCellKey = (): void => {
  const walls = roomWallCoords([0, 0, 0], [10, 5, 10]);
  const openings: readonly InteriorOpeningSpan[] = [
    { id: 'dn', kind: 'door', wall: 'north', from: [4, 1, 0], to: [5, 3, 0] },
    { id: 'ds', kind: 'door', wall: 'south', from: [4, 1, 10], to: [5, 3, 10] },
    { id: 'dw', kind: 'door', wall: 'west', from: [0, 1, 4], to: [0, 3, 5] },
    { id: 'de', kind: 'door', wall: 'east', from: [10, 1, 4], to: [10, 3, 5] },
  ];
  const input: InteriorRoomInput = {
    room_id: 'all_walls',
    kind: 'hall',
    style_dna: { arch: 'rustic', furn: 'rustic', mood: 'warm_hearth', organic: 0 },
    architecture: {
      floor_pattern: 'plank',
      baseboard: 'trim',
      wainscot: 'paneled',
      molding: 'timber_cornice',
      ceiling: 'flat',
    },
    bounds_from: [0, 0, 0],
    bounds_to: [10, 5, 10],
    openings,
    volumes: [],
    seed: 1,
  };
  for (const wc of walls) {
    const opening = openings.find(({ wall }) => wall === wc.wall);
    assert.ok(opening);
    const openingInput = { ...input, openings: [opening] };
    const entryKey = wallCellKey(wc, 4);
    const exitKey = wallCellKey(wc, 5);
    const ids = (skip: ReadonlySet<number>) =>
      emitOpeningMillwork(walls, openingInput, TILE_TUPLE, skip).map(({ id }) => id);
    assert.ok(ids(new Set()).includes(`op_${opening.id}_jl`));
    assert.deepEqual(ids(new Set([entryKey])), [
      `op_${opening.id}_jr`,
      `op_${opening.id}_hd`,
      `op_${opening.id}_thr`,
    ]);
    assert.deepEqual(ids(new Set([entryKey, exitKey])), []);
  }
  // Reserving every interior cell on all four walls suppresses all wall decor boxes.
  const allSkip = new Set<number>();
  for (const wc of walls) {
    for (let u = wc.uMin; u <= wc.uMax; u += 1) allSkip.add(wallCellKey(wc, u));
  }
  assert.ok(emitWallDecor(walls, input, TILE_TUPLE, new Set(), []).length > 0);
  assert.deepEqual(emitWallDecor(walls, input, TILE_TUPLE, allSkip, []), []);
};

testLowerPropsAndGroupingAnchors();
testFrameAnchorFallback();
testLowerItemsAnchorFallback();
testWallCellKeysAllFourWalls();
testOpeningMillAndWallDecorShareWallCellKey();
console.log('intanchorwall.test.ts passed');
