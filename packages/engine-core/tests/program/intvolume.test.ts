import { socketModel } from '../support/facing';
import { boxProfile } from '../support/interior';
import { testStructureCatalog } from '../support/look';
import assert from 'node:assert/strict';
import { parseStructureSource } from '../../src/index';
import { StructureInputError } from '../../src/project/structure/contract';
import {
  VANILLA_NBT_DATA_VERSION,
  type InteriorRoomInput,
  type InteriorSubVoxelIR,
  type LoweredInteriorProp,
} from '../../src/compiler/structure/interior/contract';
import {
  InteriorContractError,
  resolveStyleDna,
} from '../../src/compiler/structure/interior/styleDna';
import { lowerInteriorToVanillaNbt } from '../../src/compiler/structure/interior/nbtLower';
import { filterSafeExteriorCorbels } from '../../src/compiler/structure/interior/roomMask';
import { lowerVolumeAst } from '../../src/compiler/structure/interior/lowerItems';
import { buildSculptedVolumes } from '../../src/compiler/structure/interior/volume';
import { shellOf, solveRoom, lampFlags } from '../support/interior';
import { edge_plan, makeRyokanRoom, makeTavernRoom } from '../support/volumeRooms';

const testClosedStyleDnaContract = (): void => {
  for (const arch of testStructureCatalog.styles.keys()) {
    for (const furn of testStructureCatalog.styles.keys()) {
      const dna = resolveStyleDna(testStructureCatalog, { arch, furn });
      assert.equal(dna.arch, arch);
      assert.equal(dna.furn, furn);
      assert.ok(testStructureCatalog.moods.includes(dna.mood));
      assert.ok(dna.organic >= 0 && dna.organic <= 1);
    }
  }
  const j = resolveStyleDna(testStructureCatalog, {
    arch: 'modern',
    furn: 'japanese',
    organic: 0.12,
  });
  assert.deepEqual([j.arch, j.furn, j.organic], ['modern', 'japanese', 0.12]);
  for (const bad of [
    { arch: 'rustic', unknownKey: 1 },
    { arch: 'baroque' },
    { arch: 'scifi', organic: 1.5 },
    { arch: 'scifi', mood: 'neon' },
  ])
    assert.throws(() => resolveStyleDna(testStructureCatalog, bad), InteriorContractError);
};
const testFiveLayerShellAndCorbelGuard = (): void => {
  const ryokan = makeRyokanRoom();
  const shell = shellOf(ryokan, [
    [5, 2, 5],
    [5, 2, 9],
    [0, 2, 5],
    [12, 3, 5],
  ]);
  assert.equal(shell.shell_layer_count, 5);
  for (const t of 'floor_tatami,baseboard_trim,wainscot_shoji_lattice,molding_timber_cornice,ceiling_slatted'.split(
    ',',
  ))
    assert.ok(shell.boxes.some((b) => b.semantic_tag === t));
  const doorBaseboards = shell.boxes.filter(
    (b) =>
      b.semantic_tag === 'baseboard_trim' &&
      b.id.startsWith('bb_south_') &&
      (b.id.endsWith('_5') || b.id.endsWith('_6')),
  );
  assert.equal(doorBaseboards.length, 0);
  const guard = filterSafeExteriorCorbels(
    [
      [4, 2, 4],
      [0, 2, 4],
    ],
    [{ from: ryokan.bounds_from, to: ryokan.bounds_to, enclosed: true }],
    ryokan.openings,
  );
  assert.deepEqual(shell.corbel_blocked_cells, [
    [5, 2, 5],
    [5, 2, 9],
  ]);
  assert.deepEqual([guard.blocked, guard.safe], [[[4, 2, 4]], [[0, 2, 4]]]);

  const scifiShell = shellOf({
    ...ryokan,
    style_dna: resolveStyleDna(testStructureCatalog, {
      arch: 'scifi',
      mood: 'cyber_neon',
      organic: 0.2,
    }),
    architecture: {
      floor_pattern: 'grate',
      baseboard: 'led_strip',
      wainscot: 'tech_ribbed',
      molding: 'neon_channel',
      ceiling: 'coffered',
      strip_light_color: '#4ce8ff',
    },
  });
  assert.ok(scifiShell.boxes.some((b) => b.layer === 'emissive' && b.color_tint === '#4ce8ff'));
};

const testSculptedSpatialVolumes = (): void => {
  const tavern = makeTavernRoom();
  const vol = buildSculptedVolumes(testStructureCatalog, tavern);
  for (const t of 'volume_mezzanine,railing_timber,truss_king_post,truss_ridge,volume_sunken,alcove_fireplace,partition_colonnade'.split(
    ',',
  ))
    assert.ok(vol.boxes.some((b) => b.semantic_tag === t));
  assert.equal(vol.alcove_carve_specs.length, 4);
  assert.ok(vol.doorway_clearances.length >= 2);
  assert.throws(
    () =>
      buildSculptedVolumes(testStructureCatalog, {
        ...tavern,
        volumes: [{ kind: 'platform', id: 'bad', size: [3, 2], height_16: 2, edge_plan }],
      }),
    InteriorContractError,
  );
};

const testVanillaNbtLoweringInvariants = (): void => {
  const ryokan = makeRyokanRoom();
  const tavern = makeTavernRoom();
  const adversarialIR: InteriorSubVoxelIR = {
    room_id: tavern.room_id,
    units_per_block: 16,
    boxes: [
      {
        id: 'float_lamp',
        from_16: [96, 48, 96],
        to_16: [104, 56, 104],
        ...lampFlags,
        tile_id: 'lantern',
        layer: 'emissive',
      },
      {
        id: 'door_blocker',
        from_16: [48, 16, 160],
        to_16: [64, 32, 176],
        ...lampFlags,
        tile_id: 'lantern',
        layer: 'emissive',
      },
    ],
    clear_path_cells: [],
    corbel_blocked_cells: [],
  };

  for (const [room, ir] of [
    [ryokan, undefined],
    [tavern, adversarialIR],
  ] as const) {
    const lowered = lowerInteriorToVanillaNbt(testStructureCatalog, room, ir);
    assert.ok(
      lowered.data_version === VANILLA_NBT_DATA_VERSION &&
        lowered.clearance.passed &&
        lowered.clearance.min_headroom_b >= 2 &&
        lowered.clearance.blocked_opening_count === 0,
    );
  }
};

const testVolumeZoneAndDoorwayRegressions = (): void => {
  const base = makeRyokanRoom();
  const regRoom: InteriorRoomInput = {
    ...base,
    room_id: 'reg_room',
    bounds_from: [0, 0, 0],
    bounds_to: [10, 7, 10],
    openings: [{ id: 'd', kind: 'door', wall: 'south', from: [5, 1, 10], to: [5, 2, 10] }],
    volumes: [
      {
        kind: 'mezzanine',
        id: 'mez',
        on: 'north',
        depth: 3,
        y_offset_b: 3,
        railing: 'timber',
        support_pillars: true,
      },
      {
        kind: 'platform',
        id: 'south_stage',
        on: 'south',
        size: [3, 2],
        height_16: 4,
        edge_plan,
      },
      { kind: 'sunken', id: 'pit', from: [4, 4], size: [2, 2], height_16: -4, edge_plan },
    ],
    props: [
      {
        id: 'at_pillar',
        ...socketModel('std.sit', 1, 1),
        at: [1, 1, 3],
        size: [1, 1],
        facing: 'south',
      },
    ],
    stories: [],
    draperies: [],
    seed: 11,
  };
  const solved = solveRoom(regRoom);
  assert.ok(
    !solved.circulation.clear_path_cells.some((c) => c[0] === 1 && c[2] === 3) &&
      solved.placed_props[0]!.nudged,
  );
  const nbt = lowerInteriorToVanillaNbt(testStructureCatalog, regRoom);
  assert.ok(
    nbt.blocks.some((b) => b.pos[2] >= 8 && b.state.includes('slab')) &&
      !nbt.blocks.some((b) => b.pos[2] <= 2 && b.pos[1] === 1 && b.state.includes('slab')),
  );
  const shell = shellOf(regRoom);
  const pitHit = shell.boxes.some(
    (b) =>
      (b.semantic_tag ?? '').startsWith('floor_') &&
      b.from_16[0] >= 64 &&
      b.to_16[0] <= 96 &&
      b.from_16[2] >= 64 &&
      b.to_16[2] <= 96,
  );
  assert.equal(pitHit, false);

  const screenRoom: InteriorRoomInput = {
    ...regRoom,
    bounds_to: [10, 8, 10],
    openings: [{ id: 's_door', kind: 'door', wall: 'south', from: [5, 1, 10], to: [6, 2, 10] }],
    volumes: [
      {
        kind: 'partition',
        id: 'screen',
        style: 'screen',
        axis: 'x',
        at_pos: 5,
        span_from: 1,
        span_to: 9,
        doorway_at: 5,
        doorway_width: 2,
      },
    ],
    props: [],
  };
  const screenVol = buildSculptedVolumes(testStructureCatalog, screenRoom);
  assert.deepEqual(screenVol.doorway_clearances, [
    [5, 1, 5],
    [6, 1, 5],
  ]);
  const screenSolved = solveRoom(screenRoom);
  assert.ok(
    screenSolved.circulation.passed &&
      screenSolved.circulation.clear_path_cells.some((c) => c[2] < 5),
  );

  const nestedVols: InteriorRoomInput['volumes'][number][] = [];
  const nestedProps: LoweredInteriorProp[] = [];
  lowerVolumeAst(
    {
      kind: 'platform',
      id: 'dais',
      from: [1, 1],
      size: [2, 2],
      height_16: 4,
      edge_plan,
      nested: [
        { item: 'prop', spec: { id: 'p_c1', kind: 'place', model: 'sample' } },
        { item: 'prop', spec: { id: 'p_c2', kind: 'place', model: 'sample' } },
      ],
    },
    {
      name: 'r1',
      kind: 'room',
      acousticSpace: 'timber_room',
      from: [0, 0, 0],
      to: [10, 8, 10],
      enclosed: true,
    },
    nestedVols,
    nestedProps,
    [],
  );
  const in12 = (x: number, z: number) => x >= 1 && x <= 2 && z >= 1 && z <= 2;
  assert.ok(nestedProps.every((p) => in12(p.at[0], p.at[2]) && p.at[1] === 1.25));
  const daisSolved = solveRoom({
    ...screenRoom,
    volumes: nestedVols,
    props: nestedProps.map((p) => ({ ...p, ...socketModel('std.sit') })),
  });
  const [p1, p2] = daisSolved.placed_props;
  assert.ok(
    p1 &&
      p2 &&
      (p1.resolved_at[0] !== p2.resolved_at[0] || p1.resolved_at[2] !== p2.resolved_at[2]),
  );
  assert.ok(daisSolved.placed_props.every((p) => in12(p.resolved_at[0], p.resolved_at[2])));
  const chairSolve = solveRoom({
    ...screenRoom,
    volumes: [],
    props: [
      {
        id: 'd_tbl',
        ...socketModel('std.station', 3, 1),
        at: [4, 1, 4],
        size: [3, 1],
        facing: 'north',
      },
      {
        id: 'adj_cab',
        asset_alias: 'unit',
        material: 'wood' as const,
        profile: { ...boxProfile(1, 1.5), access: ['north'] as const },
        at: [4, 1, 3],
        size: [1, 1],
        facing: 'south',
      },
    ],
  });
  assert.equal(chairSolve.placed_props.find((p) => p.id === 'adj_cab')?.nudged, true);
  const badPartSrc =
    'ashfox 1 structure p { size = (11b, 8b, 11b); floor f { at = 0b; height = 6b; room r { from = (0b, 0b); size = (11b, 11b); kind = living; interior { partition s { style = screen; from = 1; to = 1000000000; } } } } }';
  assert.throws(() => parseStructureSource(badPartSrc, 'p.ashfox'), StructureInputError);
  const colPart = {
    kind: 'partition',
    id: 'cols',
    style: 'colonnade',
    axis: 'x',
    at_pos: 5,
    span_from: 1,
    span_to: 9,
    doorway_at: 1,
    doorway_width: 0,
  } as const;
  const bigPart = { ...colPart, id: 'big', style: 'screen', span_to: 1_000_000_000 } as const;
  const clampedVol = buildSculptedVolumes(testStructureCatalog, {
    ...screenRoom,
    volumes: [bigPart],
  });
  assert.ok(clampedVol.boxes.length <= 9 && clampedVol.boxes.length > 0);
  const colonnadeSolved = solveRoom({ ...screenRoom, volumes: [colPart], props: [] });
  assert.ok(colonnadeSolved.circulation.clear_path_cells.some((c) => c[0] === 2 && c[2] === 5));
  const mezStack = solveRoom({
    ...screenRoom,
    volumes: [
      { kind: 'mezzanine', id: 'loft', on: 'north', depth: 4, y_offset_b: 4, railing: 'timber' },
    ],
    props: [
      {
        id: 'gf_tbl',
        ...socketModel('std.station', 1, 1),
        at: [4, 1, 4],
        size: [1, 1],
        facing: 'north',
      },
      {
        id: 'mz_chr',
        ...socketModel('std.sit', 1, 1),
        at: [4, 5, 4],
        size: [1, 1],
        facing: 'south',
      },
    ],
  });
  assert.ok(mezStack.placed_props.every((p) => !p.nudged));
  const lowMez: InteriorRoomInput = {
    ...regRoom,
    volumes: [
      {
        kind: 'mezzanine',
        id: 'l2',
        on: 'north',
        depth: 3,
        y_offset_b: 2,
        railing: 'timber',
        support_pillars: false,
      },
    ],
    props: [
      {
        id: 'fp',
        asset_alias: 'fire',
        material: 'stone',
        profile: { ...boxProfile(2, 37 / 16), access: ['north'] },
        at: [4, 1, 2],
        size: [2, 1],
        facing: 'south',
      },
    ],
  };
  const lowFp = solveRoom(lowMez).placed_props.find((p) => p.id === 'fp')!;
  assert.ok(lowFp.nudged && lowFp.resolved_at[2] >= 4);
  const splitBase: InteriorRoomInput = {
    ...screenRoom,
    openings: [
      { id: 'n_door', kind: 'door', wall: 'north', from: [5, 1, 0], to: [5, 2, 0] },
      { id: 's_door', kind: 'door', wall: 'south', from: [5, 1, 10], to: [5, 2, 10] },
    ],
    props: [],
  };
  const splitSolved = solveRoom({
    ...splitBase,
    volumes: [{ ...colPart, id: 'wall', style: 'screen', doorway_width: 0 }],
  });
  assert.ok(!splitSolved.circulation.passed && splitSolved.circulation.blocked_opening_count >= 1);
  assert.ok(splitSolved.circulation.clear_path_cells.every((c) => c[2] < 5));
  for (const s of ['sliding_shoji', 'fusuma'] as const) {
    const mv = {
      ...splitBase,
      volumes: [{ ...colPart, id: s, style: s, doorway_at: 5, doorway_width: 2, open_ratio: 1 }],
    };
    const mvSolved = solveRoom(mv);
    assert.ok(mvSolved.circulation.passed && mvSolved.circulation.blocked_opening_count === 0);
  }
};

testClosedStyleDnaContract();
testFiveLayerShellAndCorbelGuard();
testSculptedSpatialVolumes();
testVanillaNbtLoweringInvariants();
testVolumeZoneAndDoorwayRegressions();
