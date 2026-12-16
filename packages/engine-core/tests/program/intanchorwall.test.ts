import { testStructureCatalog } from '../support/look';
import assert from 'node:assert/strict';
import type {
  StructureOpeningMeta,
  StructureRoomMeta,
} from '../../src/compiler/structure/contract';
import { OPPOSITE } from '../../src/compiler/structure/gridQuery';
import type {
  InteriorOpeningSpan,
  InteriorPropSpec,
  InteriorRoomInput,
  InteriorVolumeSpec,
  LoweredInteriorProp,
} from '../../src/compiler/structure/interior/contract';
import { transformInteriorOpByFrame } from '../../src/compiler/structure/interior/frameOp';

import { lowerInteriorAstToInput } from '../../src/compiler/structure/interior/lowerAst';
import { lowerVolumeAst } from '../../src/compiler/structure/interior/lowerItems';
import { convertPropAst, wallLineStep } from '../../src/compiler/structure/interior/lowerProps';
import { emitOpeningMillwork } from '../../src/compiler/structure/interior/arrange/opening';
import { emitWallDecor } from '../../src/compiler/structure/interior/arrange/wall';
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
import { solveRoom, boxProfile } from '../support/interior';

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
    const propAst: InteriorPropAst = {
      id: `p_${anchor}`,
      kind: 'place',
      model: 'sample',
      on: anchor,
    };
    const lowered = convertPropAst(propAst, ROOM_META, 'center', 1);
    assert.ok(lowered);
    assert.equal(lowered.facing, expected, `convertPropAst implicit facing for ${anchor}`);

    const explicit: CardinalFacing = OPPOSITE[expected];
    const overridden = convertPropAst({ ...propAst, facing: explicit }, ROOM_META, 'center', 1);
    assert.ok(overridden);
    assert.equal(overridden.facing, explicit, `convertPropAst explicit facing for ${anchor}`);

    const step = wallLineStep(
      { id: `wl_${anchor}`, kind: 'place', model: 'sample' },
      ROOM_META,
      anchor,
      2,
      1,
    );
    assert.equal(step.facing, expected, `wallLineStep implicit facing for ${anchor}`);

    const groupAst: InteriorPropAst = {
      id: 'study',
      kind: 'place',
      model: 'desk',
      arrangement: 'groups.StudyNook',
      on: anchor,
    };
    const anchorSpec = convertPropAst(groupAst, ROOM_META, 'center', 1);
    assert.equal(anchorSpec?.facing, expected);
    assert.equal(anchorSpec?.arrangement, 'groups.StudyNook');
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
      props: [{ id: `fp_${anchor}`, kind: 'place', model: 'sample', on: anchor, at: [3, 1, 3] }],
      groups: [],
      draperies: [],
      stories: [],
    };
    const framed = transformInteriorOpByFrame(testStructureCatalog, roomOp, rot90, ROOM_META);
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
    const props: LoweredInteriorProp[] = [];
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
      emitOpeningMillwork(walls, openingInput, TILE_TUPLE, 'iron_block', skip).map(({ id }) => id);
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
  assert.ok(
    emitWallDecor(testStructureCatalog, walls, input, TILE_TUPLE, new Set(), []).length > 0,
  );
  assert.deepEqual(emitWallDecor(testStructureCatalog, walls, input, TILE_TUPLE, allSkip, []), []);
};

const testWallLineTranslationPreservesGroupAndSolverDeltas = (): void => {
  const offset = [12, 2, 7] as const;
  const shift = (p: readonly [number, number, number]) =>
    [p[0] + offset[0], p[1] + offset[1], p[2] + offset[2]] as const;
  const op: InteriorRoomOp = {
    op: 'interior',
    room: 'hall',
    dna: { arch: 'rustic', organic: 0 },
    volumes: [],
    props: [{ id: 'top_s', kind: 'place', model: 'sample', on: 'south' }],
    groups: [
      {
        id: 'wl_main',
        on: ['north'],
        items: [
          { item: 'prop', spec: { id: 't1', kind: 'place', model: 'sample', size: [2, 1] } },
          { item: 'prop', spec: { id: 'sn1', kind: 'place', model: 'sample', at: [5, 1, 1] } },
          { item: 'prop', spec: { id: 'c1', kind: 'place', model: 'sample' } },
          { item: 'prop', spec: { id: 'b_exp', kind: 'place', model: 'sample', at: [7, 1, 1] } },
        ],
      },
    ],
    draperies: [],
    stories: [],
  };
  const localOpenings: readonly StructureOpeningMeta[] = [
    { kind: 'door', room: 'hall', wall: 'north', from: [1, 1, 0], to: [2, 2, 0] },
    { kind: 'door', room: 'hall', wall: 'south', from: [5, 1, 10], to: [5, 2, 10] },
  ];
  const movedRoom: StructureRoomMeta = {
    ...ROOM_META,
    from: shift(ROOM_META.from),
    to: shift(ROOM_META.to),
  };
  const movedOpenings = localOpenings.map((o) => ({
    ...o,
    from: shift(o.from),
    to: shift(o.to),
  }));
  const idFrame = { rotate: 0 as const, mirrorX: false, offset: [0, 0, 0] as const };
  const trFrame = { rotate: 0 as const, mirrorX: false, offset };
  const fId = transformInteriorOpByFrame(testStructureCatalog, op, idFrame, ROOM_META);
  const fTr = transformInteriorOpByFrame(testStructureCatalog, op, trFrame, movedRoom);
  assert.equal(fId.groups.length, 1);
  assert.equal(fTr.groups.length, 1);
  assert.equal(fId.props.length, 1);
  assert.equal(fTr.props.length, 1);
  const inId = lowerInteriorAstToInput(
    testStructureCatalog,
    fId,
    ROOM_META,
    localOpenings,
    1,
  ).roomInput;
  const inTr = lowerInteriorAstToInput(
    testStructureCatalog,
    fTr,
    movedRoom,
    movedOpenings,
    1,
  ).roomInput;
  assert.deepEqual(
    inTr.props?.map((p) => [p.id, p.group_id, p.facing]),
    inId.props?.map((p) => [p.id, p.group_id, p.facing]),
  );
  assert.deepEqual(
    inTr.props?.map((p) => p.at),
    inId.props?.map((p) => shift(p.at)),
  );
  const byId = (list: readonly InteriorPropSpec[] | undefined, id: string) =>
    list?.find((p) => p.id === id);
  assert.equal(byId(inTr.props, 't1')?.group_id, 'wl_main');
  assert.equal(byId(inTr.props, 'c1')?.group_id, 'wl_main');
  assert.equal(byId(inTr.props, 'b_exp')?.group_id, 'wl_main');
  assert.deepEqual(byId(inId.props, 'c1')?.at, [3, 1, 1]);
  assert.deepEqual(byId(inTr.props, 'c1')?.at, [15, 3, 8]);
  const resolved = (room: InteriorRoomInput) =>
    solveRoom({
      ...room,
      props: room.props?.map((p) => ({
        ...p,
        profile: boxProfile(p.size?.[0], 1, p.size?.[1]),
        material: 'wood' as const,
      })),
    });
  const sId = resolved(inId);
  const sTr = resolved(inTr);
  for (const id of ['t1', 'c1', 'b_exp']) {
    const pId = sId.placed_props.find((p) => p.id === id);
    const pTr = sTr.placed_props.find((p) => p.id === id);
    assert.ok(pId && pTr);
    assert.equal(pTr.nudged, pId.nudged);
    assert.deepEqual(
      [pTr.resolved_at[0] - pTr.original_at[0], pTr.resolved_at[2] - pTr.original_at[2]],
      [pId.resolved_at[0] - pId.original_at[0], pId.resolved_at[2] - pId.original_at[2]],
    );
    assert.deepEqual(pTr.resolved_at, shift(pId.resolved_at));
  }
  assert.equal(sId.placed_props.find((p) => p.id === 't1')?.nudged, true);
};

const assertWallLineCompositeFrameParity = (
  op: InteriorRoomOp,
  identity: InteriorRoomInput,
  rotated: InteriorRoomInput,
): void => {
  const reflection = { rotate: 0 as const, mirrorX: true, offset: [10, 0, 0] as const };
  const reflected = lowerInteriorAstToInput(
    testStructureCatalog,
    transformInteriorOpByFrame(testStructureCatalog, op, reflection, ROOM_META),
    ROOM_META,
    [],
    1,
  ).roomInput;
  const pose = (input: InteriorRoomInput, anchor: string) => {
    const p = input.props!.find((p) => p.id === 'sn@' + anchor);
    assert.equal(p?.arrangement, 'groups.StudyNook');
    return [p?.at, p?.facing];
  };
  assert.deepEqual(pose(identity, 'nw_2'), [[1, 1, 2], 'south']);
  assert.deepEqual(pose(rotated, 'nw_2'), [[13, 1, 4], 'west']);
  assert.deepEqual(pose(identity, 'north_0'), [[3, 1, 1], 'south']);
  assert.deepEqual(pose(reflected, 'north_0'), [[6, 1, 1], 'south']);
};

const testWallLineRotatedMultiAnchorPreservesGroupSemantics = (): void => {
  const op: InteriorRoomOp = {
    op: 'interior',
    room: 'hall',
    dna: { arch: 'rustic', furn: 'modern', organic: 0 },
    volumes: [],
    props: [],
    groups: [
      {
        id: 'wl_multi',
        on: ['north', 'east', 'nw'],
        items: [
          { item: 'prop', spec: { id: 't1', kind: 'place', model: 'sample', size: [2, 1] } },
          {
            item: 'prop',
            spec: {
              id: 'sn',
              kind: 'place',
              model: 'desk',
              arrangement: 'groups.StudyNook',
              size: [2, 1],
            },
          },
          { item: 'prop', spec: { id: 'c1', kind: 'place', model: 'sample' } },
          { item: 'story', spec: { id: 'tea', kind: 'tavern_meal', on_target: 't1' } },
        ],
      },
    ],
    draperies: [],
    stories: [],
  };
  const rot90 = { rotate: 90 as const, mirrorX: false, offset: [15, 0, 3] as const };
  const rotRoom: StructureRoomMeta = { ...ROOM_META, from: [5, 0, 3], to: [15, 5, 13] };
  const idFrame = { rotate: 0 as const, mirrorX: false, offset: [0, 0, 0] as const };
  const inId = lowerInteriorAstToInput(
    testStructureCatalog,
    transformInteriorOpByFrame(testStructureCatalog, op, idFrame, ROOM_META),
    ROOM_META,
    [],
    1,
  ).roomInput;
  const inRot = lowerInteriorAstToInput(
    testStructureCatalog,
    transformInteriorOpByFrame(testStructureCatalog, op, rot90, rotRoom),
    rotRoom,
    [],
    1,
  ).roomInput;
  assert.deepEqual(
    inRot.props?.map((p) => [p.id, p.group_id]),
    inId.props?.map((p) => [p.id, p.group_id]),
  );
  const t0 = inRot.props?.find((p) => p.id === 't1@north_0');
  const c0 = inRot.props?.find((p) => p.id === 'c1@north_0');
  assert.ok(t0 && c0);
  assert.equal(t0.group_id, 'wl_multi@north_0');
  assert.equal(c0.group_id, 'wl_multi@north_0');
  assert.equal(c0.at[0], t0.at[0]);
  assert.equal(c0.at[2] - t0.at[2], 4);
  assert.deepEqual(
    inRot.stories?.filter((s) => s.kind === 'tavern_meal').map((s) => s.on_target),
    ['t1@north_0', 't1@east_1', 't1@nw_2'],
  );
  assertWallLineCompositeFrameParity(op, inId, inRot);
};

testLowerPropsAndGroupingAnchors();
testFrameAnchorFallback();
testLowerItemsAnchorFallback();
testWallCellKeysAllFourWalls();
testOpeningMillAndWallDecorShareWallCellKey();
testWallLineTranslationPreservesGroupAndSolverDeltas();
testWallLineRotatedMultiAnchorPreservesGroupSemantics();
console.log('intanchorwall.test.ts passed');
