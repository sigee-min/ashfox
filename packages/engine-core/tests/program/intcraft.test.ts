import { readPaletteState as asState } from '../../src/project/structure/block';
import { literal as toLiteral } from '../support/blocks';
import assert from 'node:assert/strict';
import { evaluateInteriorAudit } from '../../src/compiler/structure/interior/audit';
import { compileRoomSurfaceClutter } from '../../src/compiler/structure/interior/clutter';
import { bakeSubVoxelContactAo } from '../../src/compiler/structure/interior/contactAo';
import type {
  InteriorPropKind,
  InteriorPropSpec,
  InteriorRoomInput,
  InteriorSubVoxelIR,
  StyleDna,
} from '../../src/compiler/structure/interior/contract';
import { testStructure } from '../support/interior';
import { compileInteriorProp } from '../../src/compiler/structure/interior/props';
import { compileInteriorProps } from '../../src/compiler/structure/interior/propBatch';
import { evaluateRoomActivities } from '../../src/compiler/structure/interior/roomActivities';
import {
  checkFinishAppropriateness,
  deriveHouseholdProfile,
} from '../../src/compiler/structure/interior/roomProfile';
import {
  buildInteriorShell,
  resolveInteriorArchitecture,
  resolveShellTiles,
} from '../../src/compiler/structure/interior/shell';
import { solveInteriorLayout } from '../../src/compiler/structure/interior/solver';
import { compileStoryVignette } from '../../src/compiler/structure/interior/vignettes';
import { emitStaircase } from '../../src/compiler/structure/ops/staircase';
import { packCellKey } from '../../src/compiler/structure/tiles/voxelKey';
import { solidsOf, solidBoxFlags } from '../support/interior';

const RUSTIC: StyleDna = {
  arch: 'rustic',
  furn: 'rustic',
  mood: 'warm_hearth',
  organic: 0.75,
};

const makeRoom = (overrides: Partial<InteriorRoomInput> = {}): InteriorRoomInput => ({
  room_id: 'kitchen',
  kind: 'kitchen',
  style_dna: RUSTIC,
  architecture: {
    floor_pattern: 'herringbone',
    baseboard: 'trim',
    wainscot: 'none',
    molding: 'none',
    ceiling: 'beamed',
  },
  bounds_from: [0, 0, 0],
  bounds_to: [9, 5, 8],
  openings: [{ id: 'd0', kind: 'door', wall: 'south', from: [4, 1, 8], to: [4, 2, 8] }],
  volumes: [],
  props: [],
  stories: [],
  draperies: [],
  seed: 42,
  ...overrides,
});

const testAuthoredPaletteAndFloorPatterns = (): void => {
  const tiles = resolveShellTiles(
    'rustic',
    {
      floor: 'birch_planks',
      wall: 'plaster_cream',
      trim: 'deepslate_bricks',
      ceiling: 'spruce_planks',
    },
    undefined,
  );
  assert.equal(tiles[0], 'birch_planks');
  assert.equal(tiles[2], 'deepslate_bricks');
  assert.equal(tiles[3], 'plaster_cream');
  assert.equal(tiles[5], 'spruce_planks');

  const hbRoom = makeRoom({
    room_palette: {
      floor: 'birch_planks',
      wall: 'plaster_cream',
      trim: 'dark_oak_planks',
    },
  });
  const hbShell = buildInteriorShell(hbRoom, testStructure(hbRoom, []), []);
  const hbBoxes = hbShell.boxes.filter((b) => b.semantic_tag === 'floor_herringbone');
  assert.ok(hbBoxes.length >= 4 * 8 * 7, 'herringbone emits 4 parquet staves per cell');
  assert.ok(
    hbBoxes.some((b) => b.tile_id === 'birch_planks'),
    'floor honors authored palette',
  );
  assert.ok(
    hbBoxes.every((b) => b.skip_mask === 15),
    'flush floor tiles skip 2cm side slivers',
  );

  for (const pat of ['plank', 'flagstone', 'tile', 'packed_earth'] as const) {
    const r = makeRoom({
      architecture: { ...makeRoom().architecture, floor_pattern: pat },
    });
    const sh = buildInteriorShell(r, testStructure(r, []), []);
    assert.ok(
      sh.boxes.some((b) => b.semantic_tag === `floor_${pat}`),
      `floor pattern ${pat} emits tagged geometry`,
    );
  }
};

const testRoleAppropriateFinishesAndRugBudget = (): void => {
  const barnArch = resolveInteriorArchitecture(RUSTIC, undefined, {
    roomKind: 'workshop',
    roomName: 'hay_barn_stall',
    area: 50,
  });
  assert.equal(barnArch.wainscot, 'none');
  assert.equal(barnArch.floor_pattern, 'packed_earth');

  const badBarn = checkFinishAppropriateness('workshop', 'threshing_floor', {
    floor_pattern: 'plank',
    baseboard: 'trim',
    wainscot: 'paneled',
    ceiling: 'open_truss',
  });
  assert.equal(badBarn.passed, false);

  const badTent = checkFinishAppropriateness('barracks', 'barracks_tent', {
    floor_pattern: 'plank',
    baseboard: 'trim',
    wainscot: 'paneled',
    ceiling: 'open_truss',
  });
  assert.equal(badTent.passed, false);

  const bigRug = compileInteriorProp(
    {
      id: 'big_rug',
      kind: 'rug',
      at: [2, 1, 2],
      size: [4, 2],
      facing: 'south',
    },
    RUSTIC,
    42,
  );
  assert.ok(bigRug.boxes.length <= 12, `rug should not spam boxes, got ${bigRug.boxes.length}`);
};

const testUnifiedOcclusion = (): void => {
  const ir: InteriorSubVoxelIR = {
    room_id: 'ao_room',
    units_per_block: 16,
    clear_path_cells: [],
    corbel_blocked_cells: [],
    boxes: [
      {
        id: 'floor_near',
        from_16: [16, 16, 16],
        to_16: [32, 16.5, 32],
        ...solidBoxFlags,
        tile_id: 'oak_planks',
        layer: 'opaque',
        semantic_tag: 'floor_plank',
      },
      {
        id: 'floor_far',
        from_16: [80, 16, 80],
        to_16: [96, 16.5, 96],
        ...solidBoxFlags,
        tile_id: 'oak_planks',
        layer: 'opaque',
        semantic_tag: 'floor_plank',
      },
      {
        id: 'cabinet_caster',
        from_16: [16, 16, 16],
        to_16: [32, 40, 26],
        ...solidBoxFlags,
        tile_id: 'dark_oak_planks',
        layer: 'opaque',
        contactShade: true,
        semantic_tag: 'cabinet',
      },
    ],
  };
  const sky = new Uint8Array(8 * 4 * 8).fill(0);
  // Make far cell sunlit (sky = 255), near cell enclosed (sky = 0).
  for (let y = 0; y < 4; y += 1) sky[(y * 8 + 5) * 8 + 5] = 255;
  const aoMap = bakeSubVoxelContactAo(ir, 0.45, { size: [8, 4, 8], sky });
  const renamed = ir.boxes.map((b) => ({ ...b, semantic_tag: 'neon' }));
  assert.deepEqual(
    bakeSubVoxelContactAo({ ...ir, boxes: renamed }, 0.45, { size: [8, 4, 8], sky }),
    aoMap,
  );
  const nearMin = Math.min(...aoMap.get('floor_near')!);
  const farMax = Math.max(...aoMap.get('floor_far')!);
  assert.ok(
    nearMin < farMax - 0.15,
    `expected strong unified occlusion contrast (${nearMin} vs ${farMax})`,
  );
};

const testStairRailOccupancy = (): void => {
  const rail = 'minecraft:oak_fence';
  const writes = new Set<string>();
  const geom = emitStaircase(
    {
      reserve: () => {},
      ownerPath: 'craft.ashfox',
      size: [10, 8, 9],
      room: null,
      openings: [],
      blockAt: () => undefined,
      put: (x, y, z, state) => {
        if (toLiteral(state) === rail) writes.add([x, y, z].join(','));
      },
      carve: (x, y, z) => {
        writes.delete([x, y, z].join(','));
      },
      resolve: (state) => ({ state: asState(state), assetAlias: null }),
      fail: (code, message) => assert.fail(code + message),
    },
    {
      style: 'straight',
      at: [3, 3],
      mirrored: false,
      yFrom: 0,
      yTo: 4,
      facing: 'east',
      width: 1,
      stair: 'minecraft:oak_stairs',
      rail,
      headroom: 2,
    },
  );
  const stairRoom = makeRoom({
    stairs: [
      {
        id: 's0',
        style: 'straight',
        y_from: 0,
        y_to: 4,
        facing: 'east',
        exit_facing: geom.exitFacing,
        step_cells: geom.stepCells,
        entry_cells: geom.entryCells,
        exit_cells: geom.exitCells,
        rail_cells: geom.railCells,
      },
    ],
  });
  const occ = testStructure(stairRoom, []);
  const floorRail = geom.railCells.find(([, y]) => y === 1);
  assert.ok(floorRail, 'expected a floor-level stair rail cell');
  assert.ok(writes.has(floorRail.join(',')), 'floor-level rail was placed');
  assert.ok(
    occ.solids.has(packCellKey(floorRail[0], floorRail[2])),
    'floor-level stair rail cell is marked solid in occupancy',
  );
};

const testCraftPropsClutterVignettesAndActivities = (): void => {
  const craftKinds: readonly InteriorPropKind[] = [
    'cooking_stove',
    'pot_rack',
    'washstand',
    'loom',
    'woodpile',
    'grain_sacks',
    'linen_basket',
    'spice_shelf',
    'tool_rack',
    'quench_trough',
    'anvil',
    'bench',
  ];
  for (const kind of craftKinds) {
    const res = compileInteriorProp(
      { id: `p_${kind}`, kind, at: [2, 1, 2], facing: 'south' },
      RUSTIC,
      99,
    );
    assert.ok(res.boxes.length >= 5, `craft prop ${kind} should have detailed geometry`);
  }
  const wood = compileInteriorProp(
    { id: 'wp', kind: 'woodpile', at: [2, 1, 2], facing: 'south' },
    RUSTIC,
    99,
  );
  assert.ok(
    wood.boxes.some((b) => Math.abs(b.rotation_y_deg ?? 0) > 0.1),
    'casual floor prop receives organic micro-jitter',
  );

  const prepSpecs: readonly InteriorPropSpec[] = [
    {
      id: 'prep_tbl',
      kind: 'table',
      at: [2, 1, 2],
      size: [2, 1],
      facing: 'south',
    },
  ];
  const prepCompiled = compileInteriorProps(prepSpecs, RUSTIC, 7);
  const prepClutter = compileRoomSurfaceClutter(
    prepSpecs,
    prepCompiled.surface_y_map,
    [],
    RUSTIC,
    7,
    'kitchen',
  );
  assert.ok(
    prepClutter.every((b) => (b.semantic_tag ?? '').startsWith('clutter:kitchen_prep:')),
    'kitchen table receives kitchen_prep surface clutter',
  );

  const story = {
    id: 'st0',
    kind: 'tavern_meal' as const,
    on_target: 'prep_tbl',
    surface_y_16: 32,
    center_xz_16: [48, 40] as const,
    facing: 'south' as const,
    facing_source: 'authored' as const,
  };
  const humble = compileStoryVignette(
    story,
    RUSTIC,
    7,
    deriveHouseholdProfile('living', 'cottage', RUSTIC, 40, 7),
  );
  const wealthy = compileStoryVignette(
    story,
    RUSTIC,
    7,
    deriveHouseholdProfile('tavern', 'taproom', RUSTIC, 120, 7),
  );
  assert.ok(
    wealthy.boxes.length > humble.boxes.length,
    'prosperous household vignette adds rich detail',
  );

  const kitchen = makeRoom({
    props: [
      {
        id: 'st',
        kind: 'cooking_stove',
        at: [2, 1, 1],
        size: [2, 1],
        facing: 'south',
      },
      {
        id: 'cb',
        kind: 'cabinet',
        at: [5, 1, 1],
        size: [2, 1],
        facing: 'south',
      },
      {
        id: 'tb',
        kind: 'dining_set',
        at: [2, 1, 4],
        size: [2, 1],
        facing: 'south',
      },
      {
        id: 'pr',
        kind: 'pot_rack',
        at: [2, 4, 1],
        size: [2, 1],
        facing: 'south',
        mount_on: 'ceiling',
      },
    ],
  });
  const act = evaluateRoomActivities(kitchen);
  assert.equal(
    act.ratio,
    1,
    `kitchen should satisfy all activities, missing: ${act.missing.join(',')}`,
  );
  const occ = testStructure(kitchen, []);
  const sh = buildInteriorShell(kitchen, occ, []);
  const solved = solveInteriorLayout(kitchen, occ, sh.boxes);
  const audit = evaluateInteriorAudit({
    room: solved.resolved_room,
    ir: {
      room_id: kitchen.room_id,
      units_per_block: 16,
      boxes: solved.boxes,
      clear_path_cells: solved.circulation.clear_path_cells,
      corbel_blocked_cells: [],
    },
    circulation: solved.circulation,
    solids: solidsOf(kitchen),
    sunShafts: [],
    playableMeta: {
      schema_version: 1,
      room_id: kitchen.room_id,
      acoustic_space: 'timber_room',
      hooks: solved.hooks,
      clear_path_cells: solved.circulation.clear_path_cells,
      walkable_ratio: 0.7,
    },
  });
  assert.equal(audit.metrics.finish_appropriate, true);
  assert.equal(audit.metrics.activity_completeness_ratio, 1);
};

testAuthoredPaletteAndFloorPatterns();
testRoleAppropriateFinishesAndRugBudget();
testUnifiedOcclusion();
testStairRailOccupancy();
testCraftPropsClutterVignettesAndActivities();
console.log('ashfox interior high-craft overhaul tests ok');
