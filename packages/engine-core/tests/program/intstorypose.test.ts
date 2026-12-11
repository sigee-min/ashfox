import assert from 'node:assert/strict';
import type { CardinalFacing } from '../../src/project/structure/contract';
import type { InteriorRoomOp } from '../../src/project/structure/interiorDef';
import type {
  StructureOpeningMeta,
  StructureRoomMeta,
} from '../../src/compiler/structure/contract';
import {
  SUBVOXEL_UNITS_PER_BLOCK,
  type InteriorPropSpec,
  type InteriorRoomInput,
  type InteriorStorySpec,
  type SubVoxelBoxIR,
} from '../../src/compiler/structure/interior/contract';
import { lowerInteriorAstToInput } from '../../src/compiler/structure/interior/lowerAst';
import { solveRoom } from '../support/interior';

const U = SUBVOXEL_UNITS_PER_BLOCK;

const makeRoom = (
  props: readonly InteriorPropSpec[],
  stories: readonly InteriorStorySpec[],
): InteriorRoomInput => ({
  room_id: 'story_pose_room',
  kind: 'tavern',
  style_dna: { arch: 'rustic', furn: 'rustic', mood: 'warm_hearth', organic: 0 },
  architecture: {
    floor_pattern: 'plank',
    baseboard: 'trim',
    wainscot: 'paneled',
    ceiling: 'beamed',
  },
  bounds_from: [0, 0, 0],
  bounds_to: [10, 5, 10],
  openings: [{ id: 'door_s', kind: 'door', wall: 'south', from: [5, 1, 10], to: [5, 2, 10] }],
  volumes: [],
  props,
  stories,
  draperies: [],
  seed: 19,
});

const propGeometryCenterXz = (
  boxes: readonly SubVoxelBoxIR[],
  propId: string,
): readonly [number, number] => {
  const owned = boxes.filter((b) => b.id.startsWith(`${propId}:`));
  assert.ok(owned.length > 0, `expected compiled boxes for prop ${propId}`);
  const minX = Math.min(...owned.map((b) => b.from_16[0]));
  const maxX = Math.max(...owned.map((b) => b.to_16[0]));
  const minZ = Math.min(...owned.map((b) => b.from_16[2]));
  const maxZ = Math.max(...owned.map((b) => b.to_16[2]));
  return [(minX + maxX) / 2, (minZ + maxZ) / 2];
};

const assertStoryAlignedWithTarget = (
  solved: ReturnType<typeof solveRoom>,
  storyId: string,
  targetId: string,
  expectedFacing: CardinalFacing,
): void => {
  const story = solved.resolved_room.stories?.find((s) => s.id === storyId);
  assert.ok(story, `missing resolved story ${storyId}`);
  const [geomCx, geomCz] = propGeometryCenterXz(solved.boxes, targetId);
  assert.deepEqual(
    story.center_xz_16,
    [geomCx, geomCz],
    `story ${storyId} center must match compiled target ${targetId} geometry center`,
  );
  assert.equal(story.facing, expectedFacing, `story ${storyId} facing mismatch`);

  const hook = solved.hooks.find((h) => h.kind === 'station' && h.id === `${storyId}:station`);
  assert.ok(hook && hook.kind === 'station', `missing station hook for ${storyId}`);
  assert.deepEqual(hook.position, [geomCx / U, story.surface_y_16 / U, geomCz / U]);
  assert.equal(hook.facing, expectedFacing);

  const vignetteBoxes = solved.boxes.filter((b) => b.id.startsWith(`${storyId}:`));
  assert.ok(vignetteBoxes.length > 0, `expected vignette boxes for ${storyId}`);
  for (const box of vignetteBoxes) {
    assert.ok(box.from_16[0] >= geomCx - 8 && box.to_16[0] <= geomCx + 8);
    assert.ok(box.from_16[2] >= geomCz - 8 && box.to_16[2] <= geomCz + 8);
  }
};

const testAllFourCardinalPosesAndFixedAnchorDelta = (): void => {
  const cases: readonly {
    readonly name: string;
    readonly at: readonly [number, number, number];
    readonly initialFacing: CardinalFacing;
    readonly expectedFacing: CardinalFacing;
    readonly expectShift?: readonly [number, number];
  }[] = [
    {
      name: 'west_wall_east',
      at: [1, 1, 4],
      initialFacing: 'south',
      expectedFacing: 'east',
      expectShift: [-8, 8],
    },
    {
      name: 'east_wall_west',
      at: [9, 1, 4],
      initialFacing: 'east',
      expectedFacing: 'west',
      expectShift: [0, 0],
    },
    {
      name: 'north_wall_south',
      at: [4, 1, 1],
      initialFacing: 'east',
      expectedFacing: 'south',
      expectShift: [8, -8],
    },
    {
      name: 'south_wall_north',
      at: [4, 1, 9],
      initialFacing: 'south',
      expectedFacing: 'north',
      expectShift: [0, 0],
    },
  ];

  for (const c of cases) {
    const preW = c.initialFacing === 'east' || c.initialFacing === 'west' ? 1 : 2;
    const preD = c.initialFacing === 'east' || c.initialFacing === 'west' ? 2 : 1;
    const preCenter: readonly [number, number] = [
      (c.at[0] + preW / 2) * U,
      (c.at[2] + preD / 2) * U,
    ];
    const room = makeRoom(
      [
        {
          id: 'bar',
          kind: 'counter',
          at: c.at,
          size: [2, 1],
          facing: c.initialFacing,
          facing_explicit: false,
        },
      ],
      [
        {
          id: 'meal',
          kind: 'tavern_meal',
          on_target: 'bar',
          surface_y_16: 30,
          center_xz_16: preCenter,
          facing: c.initialFacing,
          facing_explicit: false,
        },
      ],
    );
    const solved = solveRoom(room);
    const resolvedBar = solved.resolved_room.props?.find((p) => p.id === 'bar');
    assert.equal(resolvedBar?.facing, c.expectedFacing, `${c.name}: bar must rotate`);
    assertStoryAlignedWithTarget(solved, 'meal', 'bar', c.expectedFacing);
    const resolvedStory = solved.resolved_room.stories?.[0];
    assert.ok(resolvedStory);
    if (c.expectShift && resolvedBar?.at[0] === c.at[0] && resolvedBar?.at[2] === c.at[2]) {
      assert.deepEqual(
        [
          resolvedStory.center_xz_16[0] - preCenter[0],
          resolvedStory.center_xz_16[1] - preCenter[1],
        ],
        c.expectShift,
        `${c.name}: fixed-anchor 2x1 rotation must shift center by expected subvoxel delta`,
      );
    }
  }
};

const testTranslationAndRotationCompose = (): void => {
  const room = makeRoom(
    [
      {
        id: 'blocker',
        kind: 'cabinet',
        at: [1, 1, 3],
        size: [2, 1],
        facing: 'east',
        facing_explicit: true,
      },
      {
        id: 'bar',
        kind: 'counter',
        at: [1, 1, 4],
        size: [2, 1],
        facing: 'south',
        facing_explicit: false,
      },
    ],
    [
      {
        id: 'meal',
        kind: 'tavern_meal',
        on_target: 'bar',
        surface_y_16: 30,
        center_xz_16: [32, 72],
        facing: 'south',
        facing_explicit: false,
      },
    ],
  );
  const solved = solveRoom(room);
  const placement = solved.placed_props.find((p) => p.id === 'bar');
  const resolvedBar = solved.resolved_room.props?.find((p) => p.id === 'bar');
  assert.ok(placement?.nudged, 'bar must be translated away from blocker');
  assert.equal(resolvedBar?.facing, 'east', 'nudged west-wall bar must also rotate to east');
  assertStoryAlignedWithTarget(solved, 'meal', 'bar', 'east');
};

const testAstLoweringImplicitVsExplicitFacing = (): void => {
  const roomMeta: StructureRoomMeta = {
    name: 'tavern_hall',
    kind: 'tavern',
    acousticSpace: 'timber_room',
    from: [0, 0, 0],
    to: [10, 5, 10],
    enclosed: true,
  };
  const openings: readonly StructureOpeningMeta[] = [
    { room: 'tavern_hall', kind: 'door', wall: 'south', from: [5, 1, 10], to: [5, 2, 10] },
  ];
  const op: InteriorRoomOp = {
    op: 'interior',
    room: 'tavern_hall',
    dna: { arch: 'rustic', furn: 'rustic', mood: 'warm_hearth', organic: 0 },
    volumes: [],
    groups: [],
    draperies: [],
    props: [
      { id: 'bar_a', kind: 'counter', at: [1, 1, 3], size: [2, 1] },
      { id: 'bar_b', kind: 'counter', at: [1, 1, 6], size: [2, 1] },
    ],
    stories: [
      { id: 'implicit_story', kind: 'tavern_meal', on_target: 'bar_a' },
      { id: 'explicit_story', kind: 'tavern_meal', on_target: 'bar_b', facing: 'north' },
      { id: 'floor_story', kind: 'tea_ceremony', on_target: 'floor', facing: 'west' },
    ],
  };

  const lowered = lowerInteriorAstToInput(op, roomMeta, openings, 7).roomInput;
  const loweredImplicit = lowered.stories?.find((s) => s.id === 'implicit_story');
  const loweredExplicit = lowered.stories?.find((s) => s.id === 'explicit_story');
  assert.equal(loweredImplicit?.facing_explicit, false, 'omitted story facing must be implicit');
  assert.equal(loweredExplicit?.facing_explicit, true, 'authored story facing must be explicit');

  const solved = solveRoom(lowered);
  assert.equal(solved.resolved_room.props?.find((p) => p.id === 'bar_a')?.facing, 'east');
  assert.equal(solved.resolved_room.props?.find((p) => p.id === 'bar_b')?.facing, 'east');
  assertStoryAlignedWithTarget(solved, 'implicit_story', 'bar_a', 'east');
  assertStoryAlignedWithTarget(solved, 'explicit_story', 'bar_b', 'north');

  const floorStory = solved.resolved_room.stories?.find((s) => s.id === 'floor_story');
  assert.deepEqual(floorStory?.center_xz_16, [88, 88]);
  assert.equal(floorStory?.facing, 'west');
};

testAllFourCardinalPosesAndFixedAnchorDelta();
testTranslationAndRotationCompose();
testAstLoweringImplicitVsExplicitFacing();
console.log('intstorypose tests passed');
