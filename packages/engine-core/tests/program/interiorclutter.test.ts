import { testStructureCatalog } from '../support/look';
import { furnitureFixture } from '../support/camera';
import { socketModel } from '../support/facing';
import { resolveInteriorArchitecture } from '../../src/compiler/structure/interior/shell';
import { boxProfile } from '../support/interior';
import assert from 'node:assert/strict';
import {
  SUBVOXEL_UNITS_PER_BLOCK,
  type InteriorPropSpec,
  type InteriorRoomInput,
  type StyleDna,
} from '../../src/compiler/structure/interior/contract';
import { evaluateInteriorAudit } from '../../src/compiler/structure/interior/audit';
import { emitPlayableInteriorMeta } from '../../src/compiler/structure/interior/hooksBridge';

import { generateInteriorSunShafts } from '../../src/compiler/structure/interior/sunShaft';
import { shellOf, snapshotOf, solidsOf, solveRoom, solidBoxFlags } from '../support/interior';

const edge_plan = { step: 'south', rail: 'south' } as const;
const makeRoom = (
  style_dna: StyleDna,
  props: readonly InteriorPropSpec[],
  stories: InteriorRoomInput['stories'] = [],
  seed = 101,
): InteriorRoomInput => ({
  room_id: `room_${style_dna.arch}`,
  kind: 'tavern',
  style_dna,
  architecture: resolveInteriorArchitecture(testStructureCatalog, style_dna),
  bounds_from: [0, 0, 0],
  bounds_to: [12, 6, 12],
  openings: [
    {
      id: 'south_door',
      kind: 'door',
      wall: 'south',
      from: [6, 1, 12],
      to: [6, 2, 12],
    },
    {
      id: 'east_win',
      kind: 'window',
      wall: 'east',
      from: [12, 2, 4],
      to: [12, 3, 5],
    },
  ],
  volumes: [
    { kind: 'platform', id: 'stage', from: [5, 8], size: [2, 2], height_16: 4, edge_plan },
    { kind: 'sunken', id: 'pit', from: [5, 5], size: [2, 2], height_16: -4, edge_plan },
  ],
  props,
  stories,
  draperies: [],
  seed,
});

const auditSolvedRoom = (room: InteriorRoomInput) => {
  const shell = shellOf(room);
  const solved = solveRoom(room, shell.boxes);
  const ir = {
    room_id: room.room_id,
    units_per_block: SUBVOXEL_UNITS_PER_BLOCK,
    boxes: solved.boxes,
    clear_path_cells: solved.circulation.clear_path_cells,
    corbel_blocked_cells: shell.corbel_blocked_cells,
  };
  const sunShafts = generateInteriorSunShafts(testStructureCatalog, solved.resolved_room);
  const meta = emitPlayableInteriorMeta(
    testStructureCatalog,
    solved.resolved_room,
    ir,
    solved.hooks,
    'timber_room',
  );
  const audit = evaluateInteriorAudit(testStructureCatalog, {
    room: solved.resolved_room,
    mounts: solved.custom_mounts,
    ir,
    circulation: solved.circulation,
    solids: solidsOf(solved.resolved_room),
    sunShafts,
    playableMeta: meta,
  });
  return { shell, solved, ir, audit };
};

const testClutterSeatingAndStoryNonOverlap = (): void => {
  const dna: StyleDna = {
    arch: 'rustic',
    furn: 'rustic',
    mood: 'warm_hearth',
    organic: 0.75,
  };
  const props: readonly InteriorPropSpec[] = [
    {
      id: 'story_tbl',
      ...socketModel('std.station', 2, 1),
      at: [3, 1, 3],
      size: [2, 1],
      facing: 'south',
    },
    {
      id: 'bare_tbl',
      ...socketModel('std.station', 2, 1),
      at: [7, 1, 3],
      size: [2, 1],
      facing: 'south',
    },
    {
      id: 'bare_low',
      asset_alias: 'meal',
      profile: boxProfile(2, 0.5),
      at: [3, 1, 6],
      size: [2, 1],
      facing: 'south',
    },
    {
      id: 'bare_ctr',
      ...socketModel('std.station', 2, 1, ['north']),
      at: [1, 1, 8],
      size: [2, 1],
      facing: 'east',
    },
    {
      id: 'bare_lctr',
      asset_alias: 'bar',
      profile: {
        ...boxProfile(2, 14 / 16, 2),
        footprint: [
          [0, 0, 2, 1],
          [0, 1, 1, 2],
        ],
      },
      at: [8, 1, 6],
      size: [2, 2],
      facing: 'west',
    },
    {
      id: 'bare_ns',
      asset_alias: 'side',
      profile: boxProfile(1, 13 / 16),
      at: [1, 1, 1],
      size: [1, 1],
      facing: 'south',
    },
    {
      id: 'bare_cab',
      asset_alias: 'unit',
      material: 'wood' as const,
      profile: { ...boxProfile(1, 1.5), access: ['north'] as const },
      at: [10, 1, 1],
      size: [1, 1],
      facing: 'south',
    },
    {
      id: 'bare_shf',
      asset_alias: 'shelf',
      material: 'wood',
      profile: { ...boxProfile(2, 28 / 16), access: ['north'] },
      at: [5, 1, 1],
      size: [2, 1],
      facing: 'south',
    },
    {
      id: 'ws_wall',
      asset_alias: 'ledge',
      profile: { ...boxProfile(2, 1.5 / 16), mount: 'wall' },
      mount_on: 'wall',
      at: [7, 2, 1],
      size: [2, 1],
      facing: 'south',
    },
    {
      id: 'bare_fp',
      asset_alias: 'fire',
      material: 'stone',
      profile: { ...boxProfile(2, 37 / 16), access: ['north'] },
      against: 'wall',
      at: [9, 1, 1],
      size: [2, 1],
      facing: 'south',
    },
    {
      id: 'bare_term',
      asset_alias: 'monitor',
      profile: { ...boxProfile(2), access: ['north'] },
      material: 'metal',
      at: [1, 1, 4],
      size: [2, 1],
      facing: 'east',
    },
    { id: 'sit_ch', ...socketModel('std.sit', 1, 1), at: [3, 1, 4], facing: 'north' },
  ];
  const room = makeRoom(dna, props, [
    {
      id: 'meal_story',
      kind: 'tavern_meal',
      on_target: 'story_tbl',
      surface_y_16: 32,
      center_xz_16: [64, 56],
      facing: 'south',
      facing_source: 'inherited',
    },
  ]);
  const { solved, ir, audit } = auditSolvedRoom(room);
  assert.equal(audit.passed, true, JSON.stringify(audit.hard_gates));
  assert.equal(audit.metrics.floating_block_count, 0);
  assert.equal(audit.metrics.blocked_opening_count, 0);
  assert.ok(audit.metrics.min_headroom_b >= 2.0);

  const storyClutter = ir.boxes.filter((b) => b.id.startsWith('story_tbl:clutter_'));
  assert.equal(storyClutter.length, 0, 'explicit story target must not receive auto-clutter');

  assert.equal(solved.placed_props.find((p) => p.id === 'ws_wall')?.surface_y_16, 33.5);
  assert.ok(
    ir.boxes.every((b) => !b.id.includes(':clutter_')),
    'Undeclared items cannot be inferred from furniture ids',
  );
};

const testMoodEmissivesAndShellWallFinishing = (): void => {
  const seenLampColors = new Set<string>();
  const seenEmberColors = new Set<string>();
  for (const mood of testStructureCatalog.moods) {
    const dna: StyleDna = {
      arch: 'modern',
      furn: 'modern',
      mood,
      organic: 0.2,
    };
    const pal = testStructureCatalog.mood(mood, 'interiorclutter');
    seenLampColors.add(pal.fixture_tint);
    seenEmberColors.add(pal.fire_tint);
    const room = makeRoom(
      dna,
      [
        {
          id: 'fp',
          asset_alias: 'fire',
          material: 'stone',
          profile: { ...boxProfile(2, 37 / 16), access: ['north'] },
          against: 'wall',
          at: [2, 1, 1],
          size: [2, 1],
          facing: 'south',
        },
        {
          id: 'ns',
          ...socketModel('std.station', 1, 1),
          at: [6, 1, 1],
          size: [1, 1],
          facing: 'south',
        },
      ],
      [
        {
          id: 'meal',
          kind: 'tavern_meal',
          on_target: 'ns',
          surface_y_16: 32,
          center_xz_16: [104, 24],
          facing: 'south',
          facing_source: 'inherited',
        },
      ],
    );
    const { shell, ir, audit } = auditSolvedRoom(room);
    assert.equal(
      audit.hard_gates.every((g) => g.passed),
      true,
      `mood ${mood} failed hard gates ${JSON.stringify(audit.hard_gates.filter((g) => !g.passed))}`,
    );
    assert.ok(
      ir.boxes.some((b) => b.semantic_tag === 'wall_sconce' && b.color_tint === pal.fixture_tint),
      `expected wall_sconce with mood lamp tint for ${mood}`,
    );
    assert.ok(
      shell.boxes.some(
        (b) => b.semantic_tag === 'ceiling_coffered_cove' && b.color_tint === pal.strip,
      ),
      `expected coffered light cove with mood strip tint for ${mood}`,
    );
    assert.ok(
      ir.boxes.some((b) => b.id.includes('flame_halo') && b.color_tint === pal.fire_tint),
      `expected candle flame with mood ember tint for ${mood}`,
    );
  }
  assert.equal(seenLampColors.size, testStructureCatalog.moods.length);
  assert.ok(seenEmberColors.size >= 4);

  const shellRoom = makeRoom(
    { arch: 'rustic', furn: 'rustic', mood: 'warm_hearth', organic: 0.5 },
    [
      {
        id: 't',
        ...socketModel('std.station', 2, 1),
        at: [5, 1, 5],
        size: [2, 1],
        facing: 'south',
      },
    ],
  );
  const { shell, ir, audit } = auditSolvedRoom(shellRoom);
  for (const tag of ['corner_post', 'baseboard_corner']) {
    assert.ok(
      shell.boxes.some((b) => b.semantic_tag === tag),
      `expected shell tag ${tag}`,
    );
  }
  for (const tag of ['wall_sconce', 'wall_frame', 'wall_shelf']) {
    assert.ok(
      ir.boxes.some((b) => b.semantic_tag === tag),
      `expected solved wall decor tag ${tag}`,
    );
  }
  const doorWallDecor = ir.boxes.filter(
    (b) =>
      (b.semantic_tag === 'wall_sconce' ||
        b.semantic_tag === 'wall_frame' ||
        b.semantic_tag === 'wall_shelf') &&
      b.id.includes('_south_6_'),
  );
  assert.equal(doorWallDecor.length, 0, 'wall decor must skip openings');
  assert.ok(audit.metrics.min_headroom_b >= 2.0);

  // Confirm floating checks are NOT weakened for floor/tabletop items.
  const boxes = [
    ...ir.boxes,
    {
      id: 'floating_cup',
      from_16: [80, 40, 80],
      to_16: [83, 43, 83],
      ...solidBoxFlags,
      tile_id: 'terracotta',
      layer: 'opaque',
      semantic_tag: 'clutter:ceramic_pitcher',
    },
  ] satisfies typeof ir.boxes;
  const circulation = snapshotOf(shellRoom, boxes);
  const advIr = { ...ir, boxes, clear_path_cells: circulation.clear_path_cells };
  const advAudit = evaluateInteriorAudit(testStructureCatalog, {
    room: shellRoom,
    ir: advIr,
    circulation,
    solids: solidsOf(shellRoom),
    sunShafts: [],
    playableMeta: emitPlayableInteriorMeta(
      testStructureCatalog,
      shellRoom,
      advIr,
      [],
      'timber_room',
    ),
  });
  assert.equal(advAudit.metrics.floating_block_count, 1);
};

const testHeroFurnitureSilhouettes = () => {
  for (const [asset, upper, lower] of [
    ['parlor_sofa', 'back', 'base'],
    ['oak_chair', 'rail', 'seat'],
    ['spruce_dining_table', 'top', 'apron'],
  ] as const) {
    const { mount, cubes } = furnitureFixture(asset);
    const top = cubes.find((c) => c.name.endsWith(upper))!.bounds!;
    const bottom = cubes.find((c) => c.name.endsWith(lower))!.bounds!;
    assert.ok(top.to[1] > bottom.to[1], asset);
    assert.equal(mount.colliders[0]!.material, 'wood');
  }
};
testClutterSeatingAndStoryNonOverlap();
testMoodEmissivesAndShellWallFinishing();
testHeroFurnitureSilhouettes();
console.log('ashfox interior clutter, wall finishing & mood lighting tests ok');
