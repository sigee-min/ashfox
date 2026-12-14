import { boxProfile } from '../support/interior';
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
import { transformInteriorOpByFrame } from '../../src/compiler/structure/interior/frameOp';

import { compileInteriorProps } from '../../src/compiler/structure/interior/propBatch';
import { IDENTITY_FRAME } from '../../src/compiler/structure/weather/weathering';
import { solveRoom } from '../support/interior';

const U = SUBVOXEL_UNITS_PER_BLOCK;

const makeRoom = (
  props: readonly InteriorPropSpec[],
  stories: readonly InteriorStorySpec[],
  organic = 0,
): InteriorRoomInput => ({
  room_id: 'story_pose_room',
  kind: 'tavern',
  style_dna: { arch: 'rustic', furn: 'rustic', mood: 'warm_hearth', organic },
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
          facing_source: 'inherited',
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
        asset_alias: 'unit',
        material: 'wood' as const,
        profile: { ...boxProfile(2, 1.5), access: ['north'] as const },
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
        facing_source: 'inherited',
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
      { id: 'floor_story', kind: 'tavern_meal', on_target: 'floor', facing: 'west' },
    ],
  };

  const framed = transformInteriorOpByFrame(op, IDENTITY_FRAME, roomMeta);
  const lowered = lowerInteriorAstToInput(framed, roomMeta, openings, 7).roomInput;
  const loweredImplicit = lowered.stories?.find((s) => s.id === 'implicit_story');
  const loweredExplicit = lowered.stories?.find((s) => s.id === 'explicit_story');
  assert.equal(loweredImplicit?.facing_source, 'inherited', 'omitted story facing must inherit');
  assert.equal(loweredExplicit?.facing_source, 'authored', 'authored story facing must be sealed');

  const solved = solveRoom(lowered);
  assert.equal(solved.resolved_room.props?.find((p) => p.id === 'bar_a')?.facing, 'east');
  assert.equal(solved.resolved_room.props?.find((p) => p.id === 'bar_b')?.facing, 'east');
  assertStoryAlignedWithTarget(solved, 'implicit_story', 'bar_a', 'east');
  assertStoryAlignedWithTarget(solved, 'explicit_story', 'bar_b', 'north');

  const floorStory = solved.resolved_room.stories?.find((s) => s.id === 'floor_story');
  assert.deepEqual(floorStory?.center_xz_16, [88, 88]);
  assert.equal(floorStory?.facing, 'west');
  assert.equal(floorStory?.surface_y_16, (roomMeta.from[1] + 1) * U);
  assert.deepEqual(solved.circulation.blocked_story_ids, []);
  assert.equal(solved.circulation.passed, true);
};

const testCompiledSurfacePoseSingleAuthority = (): void => {
  const jitterRoom = makeRoom(
    [
      {
        id: 'chair_a',
        kind: 'chair',
        at: [4, 1, 4],
        size: [1, 1],
        facing: 'north',
        facing_explicit: true,
      },
    ],
    [
      {
        id: 'chair_story',
        kind: 'tavern_meal',
        on_target: 'chair_a',
        surface_y_16: 0,
        center_xz_16: [0, 0],
        facing: 'south',
        facing_source: 'inherited',
      },
    ],
    0.85,
  );
  const solvedJitter = solveRoom(jitterRoom);
  const resolvedChair = solvedJitter.resolved_room.props?.find((p) => p.id === 'chair_a');
  assert.ok(resolvedChair);
  const compiledJitter = compileInteriorProps(
    [resolvedChair],
    jitterRoom.style_dna,
    jitterRoom.seed,
  );
  const compiledPose = compiledJitter.surface_poses.get('chair_a');
  assert.ok(compiledPose, 'prop compiler must expose canonical surface pose keyed by prop id');
  const gridCenter: readonly [number, number] = [
    (resolvedChair.at[0] + 0.5) * U,
    (resolvedChair.at[2] + 0.5) * U,
  ];
  assert.ok(
    compiledPose.pivot_16[0] !== gridCenter[0] && compiledPose.pivot_16[2] !== gridCenter[1],
    'organic jitter must shift compiled surface pose away from unjittered grid center',
  );
  const jitterStory = solvedJitter.resolved_room.stories?.find((s) => s.id === 'chair_story');
  assert.ok(jitterStory);
  assert.deepEqual(jitterStory.center_xz_16, [compiledPose.pivot_16[0], compiledPose.pivot_16[2]]);
  assert.equal(jitterStory.surface_y_16, compiledPose.surface_y_16);
  assert.equal(jitterStory.facing, compiledPose.facing);
  assertStoryAlignedWithTarget(solvedJitter, 'chair_story', 'chair_a', compiledPose.facing);

  const rotRoom = makeRoom(
    [
      {
        id: 'rot_a',
        kind: 'counter',
        at: [2, 1, 4],
        size: [2, 1],
        facing: 'south',
        facing_explicit: true,
        rotation_deg: 90,
      },
      {
        id: 'rot_b',
        kind: 'counter',
        at: [6, 1, 4],
        size: [2, 1],
        facing: 'south',
        facing_explicit: true,
        rotation_deg: 90,
      },
    ],
    [
      {
        id: 'inherited_rot',
        kind: 'tavern_meal',
        on_target: 'rot_a',
        surface_y_16: 0,
        center_xz_16: [0, 0],
        facing: 'south',
        facing_source: 'inherited',
      },
      {
        id: 'authored_rot',
        kind: 'tavern_meal',
        on_target: 'rot_b',
        surface_y_16: 0,
        center_xz_16: [0, 0],
        facing: 'north',
        facing_source: 'authored',
      },
    ],
  );
  const solvedRot = solveRoom(rotRoom);
  const compiledRot = compileInteriorProps(
    solvedRot.resolved_room.props ?? [],
    rotRoom.style_dna,
    rotRoom.seed,
  );
  const rotPoseA = compiledRot.surface_poses.get('rot_a');
  const rotPoseB = compiledRot.surface_poses.get('rot_b');
  const propHookA = compiledRot.hooks.find((h) => h.kind === 'station' && h.id === 'rot_a:station');
  assert.ok(rotPoseA && rotPoseB && propHookA && propHookA.kind === 'station');
  assert.equal(
    rotPoseA.facing,
    propHookA.facing,
    'surface pose facing must match prop hook facing',
  );
  assert.notEqual(
    rotPoseA.facing,
    'south',
    '90-deg explicit rotation must update effective facing',
  );
  assertStoryAlignedWithTarget(solvedRot, 'inherited_rot', 'rot_a', rotPoseA.facing);
  assertStoryAlignedWithTarget(solvedRot, 'authored_rot', 'rot_b', 'north');
  const resolvedAuthored = solvedRot.resolved_room.stories?.find((s) => s.id === 'authored_rot');
  assert.equal(resolvedAuthored?.surface_y_16, rotPoseB.surface_y_16);
};

// Compile-time type sealing: story facing provenance must be required and closed.
const _verifyStoryFacingProvenanceSealing = (): void => {
  // @ts-expect-error missing required facing_source provenance
  const _missingSource: InteriorStorySpec = {
    id: 'unsealed',
    kind: 'tavern_meal',
    on_target: 'bar',
    surface_y_16: 30,
    center_xz_16: [32, 32],
    facing: 'north',
  };
  const _invalidSource: InteriorStorySpec = {
    id: 'invalid_source',
    kind: 'tavern_meal',
    on_target: 'bar',
    surface_y_16: 30,
    center_xz_16: [32, 32],
    facing: 'north',
    // @ts-expect-error facing_source must be closed to 'authored' | 'inherited'
    facing_source: 'auto',
  };
  void _missingSource;
  void _invalidSource;
};
void _verifyStoryFacingProvenanceSealing;

testAllFourCardinalPosesAndFixedAnchorDelta();
testTranslationAndRotationCompose();
testAstLoweringImplicitVsExplicitFacing();
testCompiledSurfacePoseSingleAuthority();
console.log('intstorypose tests passed');
