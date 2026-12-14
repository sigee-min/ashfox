import { computeOrganicTransform } from '../../src/compiler/structure/interior/propsGeo';
import assert from 'node:assert/strict';
import type {
  InteriorDraperyKind,
  InteriorPropKind,
  InteriorRoomInput,
  InteriorStoryKind,
  StyleDna,
} from '../../src/compiler/structure/interior/contract';
import { compileDrapery } from '../../src/compiler/structure/interior/drapery';
import { compileInteriorProp } from '../../src/compiler/structure/interior/props';
import { compileInteriorProps } from '../../src/compiler/structure/interior/propBatch';
import { compileStoryVignette } from '../../src/compiler/structure/interior/vignettes';
import { boxProfile, snapshotOf, solveRoom } from '../support/interior';

const ZEN_DNA: StyleDna = {
  arch: 'japanese',
  furn: 'japanese',
  mood: 'zen_daylight',
  organic: 0,
};
const TAVERN_DNA: StyleDna = {
  arch: 'rustic',
  furn: 'rustic',
  mood: 'warm_hearth',
  organic: 0.8,
};
const SCIFI_DNA: StyleDna = {
  arch: 'scifi',
  furn: 'scifi',
  mood: 'cyber_neon',
  organic: 0.25,
};

const testParametricPropsAndAutoJoin = (): void => {
  const kinds: readonly InteriorPropKind[] = [
    'table',
    'sofa',
    'shelving',
    'terminal',
    'dining_set',
    'fireplace',
    'barrel_rack',
    'display_case',
    'cabinet',
    'holo_screen',
  ];
  for (const kind of kinds) {
    const res = compileInteriorProp(
      { id: `p_${kind}`, kind, at: [2, 1, 2], size: [2, 1], facing: 'north' },
      TAVERN_DNA,
      404,
    );
    assert.ok(res.boxes.length > 0, `expected boxes for ${kind}`);
  }
  const singleSofa = compileInteriorProps(
    [{ id: 's1', kind: 'sofa', at: [2, 1, 2], size: [1, 1], facing: 'north' }],
    ZEN_DNA,
    11,
  );
  const joinedSofas = compileInteriorProps(
    [
      { id: 's1', kind: 'sofa', at: [2, 1, 2], size: [1, 1], facing: 'north' },
      { id: 's2', kind: 'sofa', at: [3, 1, 2], size: [1, 1], facing: 'north' },
    ],
    ZEN_DNA,
    11,
  );
  assert.ok(
    joinedSofas.boxes.length < singleSofa.boxes.length * 2,
    'auto-joined sofas must omit inner shared armrests',
  );
  const singleTables = compileInteriorProps(
    [
      {
        id: 't1',
        kind: 'table',
        at: [2, 1, 2],
        size: [1, 1],
        facing: 'north',
      },
    ],
    TAVERN_DNA,
    11,
  );
  const joinedTables = compileInteriorProps(
    [
      {
        id: 't1',
        kind: 'table',
        at: [2, 1, 2],
        size: [1, 1],
        facing: 'north',
      },
      {
        id: 't2',
        kind: 'table',
        at: [3, 1, 2],
        size: [1, 1],
        facing: 'north',
      },
    ],
    TAVERN_DNA,
    11,
  );
  assert.ok(
    joinedTables.boxes.length < singleTables.boxes.length * 2,
    'auto-joined tables must suppress inner corner legs',
  );
};

const testOrganicAndMounts = (): void => {
  const zen = computeOrganicTransform(77, 'chair_1', 0, undefined, true);
  assert.equal(zen.rotation_y_deg, 0);
  assert.equal(zen.offset_x_16, 0);
  assert.equal(zen.offset_z_16, 0);

  const livelyA = computeOrganicTransform(77, 'chair_1', 0.85, undefined, true);
  const livelyB = computeOrganicTransform(77, 'chair_1', 0.85, undefined, true);
  assert.deepEqual(livelyA, livelyB);
  assert.ok(Math.abs(livelyA.rotation_y_deg) > 0 && Math.abs(livelyA.rotation_y_deg) <= 13.6);

  const dining = compileInteriorProp(
    {
      id: 'dine',
      kind: 'dining_set',
      at: [4, 1, 4],
      size: [3, 1],
      facing: 'north',
    },
    TAVERN_DNA,
    404,
  );
  const chairBoxes = dining.boxes.filter((b) => b.id.includes(':chair_'));
  assert.ok(chairBoxes.some((b) => Math.abs(b.rotation_y_deg ?? 0) >= 4));
  assert.equal(dining.hooks.filter((h) => h.kind === 'sit').length, 6);

  const hearth = compileInteriorProp(
    {
      id: 'fp',
      kind: 'fireplace',
      at: [2, 1, 2],
      size: [2, 1],
      facing: 'south',
    },
    TAVERN_DNA,
    404,
  );
  assert.ok(hearth.boxes.some((b) => b.id.includes('leaning_blade')));
  assert.ok(hearth.hooks.some((h) => h.kind === 'audio_emitter' && h.cue_kind === 'fire_loop'));

  const mountRes = compileInteriorProp(
    {
      id: 'bonsai',

      at: [3, 1.25, 2],
      facing: 'south',
      mount_on: 'alcove',
      asset_alias: 'custom_bonsai',
      profile: boxProfile(),
    },
    ZEN_DNA,
    7,
  );
  assert.equal(mountRes.custom_mounts.length, 1);
  assert.equal(mountRes.custom_mounts[0]?.asset_alias, 'custom_bonsai');
  assert.equal(mountRes.custom_mounts[0]?.mount_on, 'alcove');
  assert.equal(mountRes.custom_mounts[0]?.at_16[1], 20);
};

const testStoryVignettes = (): void => {
  const stories: readonly InteriorStoryKind[] = [
    'tavern_meal',
    'scholar_study',
    'modern_workspace',
    'scifi_diagnostics',
    'hearth_prep',
    'alchemy_brew',
  ];
  const lowTableSurf = 24;
  for (const kind of stories) {
    const res = compileStoryVignette(
      {
        id: `st_${kind}`,
        kind,
        on_target: 'low_table',
        surface_y_16: lowTableSurf,
        center_xz_16: [40, 40],
        facing: 'north',
        facing_source: 'authored',
      },
      SCIFI_DNA,
      99,
    );
    assert.ok(res.boxes.length >= 4, `story ${kind} must emit micro-props`);
    for (const box of res.boxes) {
      assert.ok(
        box.from_16[1] >= lowTableSurf - 0.01,
        `story ${kind} seated at exact 1/16 surface`,
      );
    }
    assert.ok(res.hooks.some((h) => h.kind === 'station' && h.station_kind === kind));
  }
};

const testUniversalDrapery = (): void => {
  const kinds: readonly InteriorDraperyKind[] = [
    'curtains',
    'noren',
    'trailing_vine',
    'tapestry',
    'banner',
    'chains',
    'cables',
    'pipes',
  ];
  const specs = kinds.map((kind, i) => ({
    id: `d_${kind}`,
    kind,
    on_target: kind === 'noren' ? ('doors' as const) : ('windows' as const),
    from_16: [16, 64, 16 + i * 16] as const,
    to_16: [48, 32, 16 + i * 16] as const,
    facing: 'north' as const,
    sag_16: 8,
    tieback: kind === 'curtains',
    split_panels: kind === 'noren' ? 3 : 2,
  }));
  // Strip each segment's radial padding using the constant-Z cross section.
  const strand = compileDrapery({
    ...specs.find((s) => s.kind === 'cables')!,
    from_16: [16, 64, 16],
    to_16: [80, 64, 16],
    sag_16: 12,
  }).filter((b) => b.id.startsWith('d_cables:main_'));
  const radius = (strand[0]!.to_16[2] - strand[0]!.from_16[2]) / 2;
  assert.equal(strand[0]!.to_16[1] - radius, 64);
  assert.equal(strand.at(-1)!.to_16[1] - radius, 64);
  const mid = strand[Math.floor(strand.length / 2)]!;
  assert.ok(
    Math.abs(mid.from_16[1] + radius - 52) < 0.01,
    'catenary midpoint is 12 units below the anchors',
  );
  const all = specs.flatMap(compileDrapery);
  for (const kind of kinds) {
    assert.ok(
      compileDrapery(specs.find((s) => s.kind === kind)!).length >= 3,
      `drapery ${kind} must emit >=3 subvoxel boxes`,
    );
  }
  assert.ok(all.length > 30);
};

const testBfsSolverAndClearPath = (): void => {
  const baseRoom: InteriorRoomInput = {
    room_id: 'taproom',
    kind: 'tavern',
    style_dna: TAVERN_DNA,
    architecture: {
      floor_pattern: 'plank',
      baseboard: 'stone_plinth',
      wainscot: 'paneled',
      ceiling: 'open_truss',
    },
    bounds_from: [0, 0, 0],
    bounds_to: [10, 5, 10],
    openings: [
      {
        id: 'main_door',
        kind: 'door',
        wall: 'south',
        from: [5, 1, 10],
        to: [5, 2, 10],
      },
      {
        id: 'win_w',
        kind: 'window',
        wall: 'west',
        from: [0, 2, 5],
        to: [0, 3, 5],
      },
    ],
    volumes: [
      {
        kind: 'mezzanine',
        id: 'mez',
        on: 'north',
        depth: 2,
        railing: 'timber',
        stair_at: [8, 3],
      },
    ],
    props: [
      {
        id: 'bad_door_table',
        kind: 'table',
        at: [5, 1, 9],
        size: [1, 1],
        facing: 'north',
      },
      {
        id: 'bad_win_shelf',
        kind: 'shelving',
        at: [1, 1, 5],
        size: [1, 1],
        facing: 'east',
      },
      {
        id: 'center_dine',
        kind: 'dining_set',
        at: [4, 1, 4],
        size: [2, 1],
        facing: 'north',
      },
    ],
    stories: [
      {
        id: 'meal_1',
        kind: 'tavern_meal',
        on_target: 'center_dine',
        surface_y_16: 0,
        center_xz_16: [80, 72],
        facing: 'north',
        facing_source: 'inherited',
      },
    ],
    draperies: [
      {
        id: 'curtain_w',
        kind: 'curtains',
        on_target: 'windows',
        from_16: [16, 64, 80],
        to_16: [16, 32, 96],
        facing: 'west',
        sag_16: 4,
        tieback: true,
      },
    ],
    seed: 404,
  };

  const solvedA = solveRoom(baseRoom);
  const solvedB = solveRoom(baseRoom);
  assert.deepEqual(solvedA, solvedB, 'solver must be byte-deterministic');
  assert.equal(solvedA.circulation.passed, true);
  assert.equal(solvedA.circulation.blocked_opening_count, 0);
  assert.equal(solvedA.circulation.blocked_seat_count, 0);
  assert.equal(solvedA.circulation.blocked_stair_count, 0);
  assert.ok(solvedA.circulation.min_headroom_b >= 2);
  assert.ok(solvedA.placed_props.find((p) => p.id === 'bad_door_table')?.nudged);
  assert.ok(solvedA.placed_props.find((p) => p.id === 'bad_win_shelf')?.nudged);

  // Verify validator detects blocked doorway and low headroom when forced directly.
  const lowCeilBoxes = [
    {
      id: 'low_beam',
      from_16: [16, 32, 16] as const,
      to_16: [144, 48, 144] as const,
      collides: true,
      contactShade: false,
      lightSource: false,
      tile_id: 'timber_trim',
      layer: 'opaque' as const,
    },
  ];
  const lowReport = snapshotOf(baseRoom, lowCeilBoxes);
  assert.equal(lowReport.passed, false);
  assert.equal(lowReport.blocked_opening_count, 1);

  // Verify partition walls block seat reachability when doorway is absent.
  const walledRoom: InteriorRoomInput = {
    ...baseRoom,
    volumes: [
      {
        kind: 'partition',
        id: 'wall_off',
        style: 'fusuma',
        axis: 'z',
        at_pos: 3,
        span_from: 1,
        span_to: 9,
        doorway_at: 1,
        doorway_width: 0,
      },
    ],
    props: [{ id: 'trapped_chair', kind: 'chair', at: [2, 1, 2], facing: 'south' }],
    stories: [],
    draperies: [],
  };
  const trappedCompiled = compileInteriorProps(walledRoom.props!, TAVERN_DNA, 1);
  const trappedReport = snapshotOf(walledRoom, trappedCompiled.boxes);
  assert.equal(trappedReport.passed, false);
  assert.equal(trappedReport.blocked_seat_count, 1);

  // Verify axis='x' partition spans X at fixed Z=at_pos, and story follows nudged target prop.
  const xPartitionRoom: InteriorRoomInput = {
    ...baseRoom,
    volumes: [
      {
        kind: 'partition',
        id: 'x_wall',
        style: 'sliding_shoji',
        axis: 'x',
        at_pos: 4,
        span_from: 1,
        span_to: 9,
        doorway_at: 1,
        doorway_width: 0,
      },
    ],
    props: [{ id: 'north_chair', kind: 'chair', at: [2, 1, 2], facing: 'south' }],
    stories: [],
    draperies: [],
  };
  const xPartSolved = solveRoom(xPartitionRoom);
  assert.equal(
    xPartSolved.circulation.clear_path_cells.some((c) => c[2] === 4),
    false,
  );
  assert.equal(xPartSolved.circulation.blocked_seat_count, 1);

  const nudgeStoryRoom: InteriorRoomInput = {
    ...baseRoom,
    volumes: [],
    props: [
      {
        id: 'meal_tbl',
        asset_alias: 'meal',
        profile: { ...boxProfile(1, 0.5), bounds: { min: [-0.5, 0, -0.5], max: [0.5, 0.5, 0.5] } },
        at: [5, 1, 8],
        size: [1, 1],
        facing: 'north',
      },
    ],
    stories: [
      {
        id: 'meal_story',
        kind: 'tavern_meal',
        on_target: 'meal_tbl',
        surface_y_16: 24,
        center_xz_16: [5.5 * 16, 8.5 * 16],
        facing: 'north',
        facing_source: 'inherited',
      },
    ],
    draperies: [],
  };
  const nudgedSolved = solveRoom(nudgeStoryRoom);
  const movedTbl = nudgedSolved.placed_props.find((p) => p.id === 'meal_tbl')!;
  const storyHook = nudgedSolved.hooks.find(
    (h) => h.kind === 'station' && h.station_kind === 'tavern_meal',
  )!;
  assert.ok(
    movedTbl.nudged &&
      Math.abs(storyHook.position[0] - (movedTbl.resolved_at[0] + 0.5)) < 0.01 &&
      Math.abs(storyHook.position[2] - (movedTbl.resolved_at[2] + 0.5)) < 0.01,
  );
  const fracSolve = solveRoom({
    ...nudgeStoryRoom,
    stories: [],
    props: [
      { id: 'f1', kind: 'table', at: [3.49, 1, 4], size: [2, 1], facing: 'north' },
      { id: 'f2', kind: 'table', at: [5, 1, 4], size: [1, 1], facing: 'north' },
    ],
  });
  const [r1, r2] = fracSolve.placed_props;
  assert.ok(!r1!.nudged && r1!.resolved_at[0] === 3.49 && r2!.nudged);
};

const testPropRotationAndHookRegressions = (): void => {
  const ewP = { id: 'ew_tbl', kind: 'table', at: [4, 1, 4], size: [3, 1], facing: 'east' } as const;
  const ewStation = compileInteriorProp(ewP, TAVERN_DNA, 1).hooks.find(
    (h) => h.kind === 'station',
  )!;
  assert.deepEqual([ewStation.position[0], ewStation.position[2]], [4.5, 5.5]);
  const sdP = {
    id: 's_dine',
    kind: 'dining_set',
    at: [4, 1, 4],
    size: [3, 1],
    seat_count: 6,
    facing: 'south',
  } as const;
  const sitXs = compileInteriorProp(sdP, TAVERN_DNA, 2)
    .hooks.filter((h) => h.kind === 'sit')
    .map((h) => h.position[0]);
  assert.ok(sitXs.every((x) => x >= 4 && x <= 7));
  const cbP = { id: 'cab1', kind: 'cabinet', at: [2, 1, 2], size: [1, 1], facing: 'east' } as const;
  assert.ok(
    compileInteriorProp(cbP, TAVERN_DNA, 1).hooks.some(
      (h) => h.kind === 'hinge' && h.target_id === 'cab1',
    ),
  );
};

testParametricPropsAndAutoJoin();
testOrganicAndMounts();
testStoryVignettes();
testUniversalDrapery();
testBfsSolverAndClearPath();
testPropRotationAndHookRegressions();
console.log('ashfox interior props, drapery & bfs solver tests ok');
