import assert from 'node:assert/strict';
import {
  evaluateInteriorAudit,
  type InteriorAuditInput,
} from '../../src/compiler/structure/interior/audit';
import type {
  InteriorRoomInput,
  InteriorSubVoxelIR,
  SubVoxelBoxIR,
  VanillaNbtLoweringIR,
} from '../../src/compiler/structure/interior/contract';
import {
  bakeSubVoxelContactAo,
  resolveContactAoStrength,
} from '../../src/compiler/structure/interior/contactAo';
import { emitPlayableInteriorMeta } from '../../src/compiler/structure/interior/metaHooks';
import { lowerInteriorToVanillaNbt } from '../../src/compiler/structure/interior/nbtLower';
import {
  defaultSunShaftConfig,
  generateInteriorSunShafts,
  generateTranslucentWindowPanes,
} from '../../src/compiler/structure/interior/sunShaft';
import { propFitsBounds } from '../../src/compiler/structure/interior/propFootprint';
import { emitInteriorBakedMeshes } from '../../src/compiler/structure/interior/mesh';
import { northForwardInstanceYaw } from '../../src/compiler/structure/gridQuery';
import { BatchStore } from '../../src/compiler/structure/mesh/batch';
import { compileStructureUnits, parseStructureSource } from '../../src/index';
import { StructureInputError, type IntVec3 } from '../../src/project/structure/contract';
import { snapshotOf, solidsOf, solveRoom } from '../support/interior';

const box = (
  id: string,
  from_16: readonly [number, number, number],
  to_16: readonly [number, number, number],
  tile_id: string,
  layer: SubVoxelBoxIR['layer'] = 'opaque',
  extra?: Partial<SubVoxelBoxIR>,
): SubVoxelBoxIR => ({ id, from_16, to_16, tile_id, layer, ...extra });

const makeTavernRoom = (organic = 0.75, stainedGlass?: string): InteriorRoomInput => ({
  room_id: 'taproom',
  kind: 'tavern',
  style_dna: { arch: 'rustic', furn: 'rustic', mood: 'warm_hearth', organic },
  architecture: {
    floor_pattern: 'plank',
    baseboard: 'stone_plinth',
    wainscot: 'paneled',
    molding: 'timber_cornice',
    ceiling: 'open_truss',
  },
  bounds_from: [0, 0, 0],
  bounds_to: [9, 5, 9],
  openings: [
    { id: 'main_door', kind: 'door', wall: 'south', from: [4, 1, 9], to: [5, 2, 9], hinge: 'left' },
    {
      id: 'north_win',
      kind: 'window',
      wall: 'north',
      from: [3, 2, 0],
      to: [5, 3, 0],
      ...(stainedGlass ? { stained_glass_color: stainedGlass } : {}),
    },
    { id: 'south_win', kind: 'window', wall: 'south', from: [1, 2, 9], to: [2, 3, 9] },
  ],
  volumes: [
    {
      kind: 'platform',
      id: 'bard_stage',
      on: 'north',
      size: [4, 2],
      height_16: 4,
      railing: 'timber',
    },
    { kind: 'mezzanine', id: 'loft', on: 'west', depth: 2, railing: 'timber' },
    {
      kind: 'alcove',
      id: 'hearth_niche',
      alcove_kind: 'fireplace',
      wall: 'east',
      at_u: 4,
      width_b: 2,
      height_b: 3,
    },
  ],
  props: [
    { id: 'hearth', kind: 'fireplace', at: [8, 1, 4], facing: 'west' },
    { id: 'dining_1', kind: 'dining_set', at: [4.5, 1, 4.5], facing: 'north', seat_count: 4 },
    { id: 'bar_counter', kind: 'l_counter', at: [7, 1, 7], facing: 'west' },
    { id: 'display_1', kind: 'cabinet', at: [1.5, 1, 2], facing: 'east' },
  ],
  stories: [
    {
      id: 'meal_1',
      kind: 'tavern_meal',
      on_target: 'dining_1',
      surface_y_16: 32,
      center_xz_16: [72, 72],
      facing: 'north',
      facing_source: 'inherited',
    },
  ],
  seed: 404,
});

const makeTavernIr = (): InteriorSubVoxelIR => {
  const ob = (id: string, f: IntVec3, t: IntVec3, tl: string, tag: string, contact_ao?: number) =>
    box(id, f, t, tl, 'opaque', { semantic_tag: tag, ...(contact_ao ? { contact_ao } : {}) });
  const boxes: SubVoxelBoxIR[] = [];
  for (let z = 0; z <= 9; z += 1) {
    for (let x = 0; x <= 9; x += 1) {
      const [x0, z0] = [x * 16, z * 16];
      boxes.push(
        ob(`floor_${x}_${z}`, [x0, 0, z0], [x0 + 16, 16, z0 + 16], 'oak_planks', 'floor'),
        ob(`ceil_${x}_${z}`, [x0, 80, z0], [x0 + 16, 96, z0 + 16], 'spruce_planks', 'ceiling'),
      );
    }
  }
  const wb = (id: string, x: number, y: number, z: number) =>
    ob(id, [x, y * 16, z], [x + 16, y * 16 + 16, z + 16], 'plaster_white', 'wall');
  for (let y = 1; y <= 4; y += 1) {
    for (let i = 0; i <= 9; i += 1) {
      if (i < 3 || i > 5 || y < 2 || y > 3) boxes.push(wb(`wall_n_${i}_${y}`, i * 16, y, 0));
      boxes.push(wb(`wall_e_${i}_${y}`, 144, y, i * 16), wb(`wall_w_${i}_${y}`, 0, y, i * 16));
    }
  }
  boxes.push(
    ob('crimson_rug', [48, 16, 32], [96, 17, 64], 'carpet_red', 'rug'),
    ob('table_leg_1', [66, 16, 66], [68, 29, 68], 'dark_oak_planks', 'furniture_leg', 0.7),
    ob('baseboard_n', [16, 16, 16], [144, 20, 18], 'stone_bricks', 'baseboard', 0.55),
    ob('beam_joint_1', [16, 72, 16], [144, 80, 22], 'dark_oak_planks', 'beam_joint', 0.6),
    box('hearth_fire', [128, 16, 64], [144, 32, 80], 'hearth_ember', 'emissive', {
      semantic_tag: 'hearth',
      color_tint: '#ff822e',
    }),
  );
  return {
    room_id: 'taproom',
    units_per_block: 16,
    boxes,
    clear_path_cells: snapshotOf(makeTavernRoom(), boxes).clear_path_cells,
    corbel_blocked_cells: [],
  };
};

const testSubVoxelContactAoOnly = (): void => {
  const room = makeTavernRoom();
  const ir = makeTavernIr();
  const strength = resolveContactAoStrength(room.style_dna.mood);
  assert.equal(strength, 0.45);
  assert.equal(resolveContactAoStrength(room.style_dna.mood, 0.8), 0.8);
  const ao = bakeSubVoxelContactAo(ir, strength);
  assert.ok(ao.size === ir.boxes.length && ao.get('floor_4_2')!.length === 24);
  assert.deepEqual(
    [...ao.get('hearth_fire')!],
    new Array(24).fill(1),
    'emissive is never occluded',
  );
  for (const values of ao.values()) {
    for (const v of values) assert.ok(v > 0 && v <= 1, 'contact AO is an occlusion scalar');
  }
  // The floor tile under the table leg darkens only at the corner the leg touches (up face = 4).
  const legFloorTop = ao.get('floor_4_4')!;
  assert.ok(legFloorTop[4 * 4 + 3]! < legFloorTop[4 * 4 + 1]!);
  const fTile = box('fl', [24, 15, 48], [40, 16, 64], 'oak_planks', 'opaque', {
    semantic_tag: 'floor_plank',
  });
  const mkCst = (deg: number) =>
    box('tb', [32, 16, 48], [80, 32, 64], 'oak_planks', 'opaque', {
      semantic_tag: 'furniture_table',
      rotation_y_deg: deg,
      pivot_16: [56, 16, 56],
    });
  const aoRot = (deg: number) =>
    bakeSubVoxelContactAo({ ...ir, boxes: [fTile, mkCst(deg)] }, 0.8)
      .get('fl')!
      .reduce((a, b) => a + b, 0);
  assert.ok(aoRot(90) > aoRot(0));
};

const testRotatedCasterContactAoBounds = (): void => {
  const ir = { ...makeTavernIr(), boxes: [] as SubVoxelBoxIR[] };
  const aoOf = (recv: SubVoxelBoxIR, caster: SubVoxelBoxIR) =>
    bakeSubVoxelContactAo({ ...ir, boxes: [recv, caster] }, 0.8).get(recv.id)!;
  const fl = (x0: number, z0: number, x1: number, z1: number) =>
    box('fl', [x0, 15, z0], [x1, 16, z1], 'oak_planks', 'opaque', { semantic_tag: 'floor_plank' });
  const tb = (x0: number, z0: number, x1: number, z1: number, piv?: IntVec3, deg?: number) =>
    box('tb', [x0, 16, z0], [x1, 32, z1], 'oak_planks', 'opaque', {
      semantic_tag: 'furniture_table',
      ...(piv ? { pivot_16: piv, rotation_y_deg: deg } : {}),
    });
  const check90 = (r: SubVoxelBoxIR, rot: SubVoxelBoxIR, aabb: SubVoxelBoxIR, maxTop: number) => {
    const [a, b] = [aoOf(r, rot), aoOf(r, aabb)];
    for (let i = 0; i < 24; i += 1) assert.ok(Math.abs(a[i]! - b[i]!) < 1e-5);
    assert.ok(Math.min(...a.slice(16, 20)) < maxTop);
  };
  // Elongated 90-deg caster matches pre-transformed AABB at rotated extremity (z=20, dist=4 < 14).
  check90(fl(56, 16, 72, 20), tb(32, 48, 96, 64, [64, 16, 56], 90), tb(56, 24, 72, 88), 0.95);
  // Offset-pivot 90-deg caster matches pre-transformed AABB far outside unrotated bounds.
  check90(fl(32, 98, 48, 106), tb(80, 48, 96, 64, [48, 16, 48], 90), tb(32, 80, 48, 96), 0.95);
  // Negative coordinates near OCCLUSION_RADIUS_16 boundary (dist=12 < 14) match pre-transformed AABB.
  check90(
    fl(-40, -85, -24, -84),
    tb(-64, -48, 0, -32, [-32, 16, -40], 90),
    tb(-40, -72, -24, -8),
    1,
  );
  // Non-cardinal 45-deg yaw with offset pivot occludes near rotated tip (40.6, 56.6).
  const diag = aoOf(fl(36, 56, 44, 62), tb(0, 0, 64, 16, [-16, 16, 0], 45));
  assert.ok(Math.min(...diag.slice(16, 20)) < 0.95);
};

const testSunShaftsPanesAndPlayableHooks = (): void => {
  const room = makeTavernRoom();
  const ir = makeTavernIr();
  const shafts = generateInteriorSunShafts(
    room,
    defaultSunShaftConfig('warm_hearth', { sun_dir: [0.1, -0.72, 0.68] }),
  );
  assert.deepEqual([shafts.length, shafts[0]!.opening_id], [2, 'north_win']);
  assert.ok(
    shafts[0]!.alpha_top > shafts[0]!.alpha_bottom &&
      Math.abs(shafts[0]!.floor_patch_center[1] - 1.02) < 0.01,
  );
  assert.ok(
    shafts.every((s) => !('color' in s)),
    'sunlit-opening hints carry no baked light colour',
  );
  const panes = generateTranslucentWindowPanes(room);
  assert.equal(panes.length, 2);
  assert.ok(
    panes.every(
      (p) => p.double_sided && p.box.layer === 'translucent' && p.alpha > 0 && p.alpha < 1,
    ),
  );

  const playable = emitPlayableInteriorMeta(room, ir, solveRoom(room).hooks);
  assert.ok(playable.schema_version === 1 && playable.acoustic_space === 'timber_room');
  const kinds = new Set(playable.hooks.map((h) => h.kind));
  for (const k of ['sit', 'hinge', 'toggle_light', 'station', 'audio_emitter'] as const) {
    assert.ok(kinds.has(k));
  }

  const ryokan: InteriorRoomInput = {
    ...room,
    room_id: 'ryokan',
    style_dna: { arch: 'japanese', furn: 'japanese', mood: 'zen_daylight', organic: 0.1 },
    volumes: [
      {
        kind: 'partition',
        id: 'shoji',
        style: 'sliding_shoji',
        axis: 'x',
        at_pos: 5,
        span_from: 1,
        span_to: 8,
      },
      {
        kind: 'alcove',
        id: 'tokonoma',
        alcove_kind: 'tokonoma',
        wall: 'north',
        at_u: 3,
        width_b: 3,
        height_b: 2,
      },
    ],
    props: [{ id: 'cushions_1', kind: 'cushion', at: [4, 1, 4], facing: 'north', seat_count: 4 }],
    stories: [
      {
        id: 'tea',
        kind: 'tea_ceremony',
        on_target: 'low_table',
        surface_y_16: 22,
        center_xz_16: [64, 64],
        facing: 'north',
        facing_source: 'authored',
      },
    ],
  };
  const ryokanMeta = emitPlayableInteriorMeta(ryokan, ir, solveRoom(ryokan).hooks);
  assert.ok(
    ryokanMeta.hooks.some((h) => h.kind === 'slide') &&
      ryokanMeta.hooks.some((h) => h.kind === 'audio_emitter' && h.cue_kind === 'chime'),
  );
};

const withAuditBoxes = (
  input: InteriorAuditInput,
  boxes: readonly SubVoxelBoxIR[],
): InteriorAuditInput => {
  const circulation = snapshotOf(input.room, boxes);
  const ir = { ...input.ir, boxes, clear_path_cells: circulation.clear_path_cells };
  return {
    ...input,
    ir,
    circulation,
    playableMeta: { ...input.playableMeta, clear_path_cells: ir.clear_path_cells },
  };
};

const testInteriorAuditPassAndFailureGates = (): void => {
  const room = makeTavernRoom(0.75, '#f59e42');
  const ir = makeTavernIr();
  const sunShafts = generateInteriorSunShafts(room);
  const playableMeta = emitPlayableInteriorMeta(room, ir, solveRoom(room).hooks);
  const circulation = snapshotOf(room, ir.boxes);
  const passInput: InteriorAuditInput = {
    room,
    ir,
    circulation,
    solids: solidsOf(room),
    sunShafts,
    playableMeta,
  };
  const passReport = evaluateInteriorAudit(passInput);

  assert.equal(passReport.passed, true, JSON.stringify(passReport));
  assert.ok(passReport.score >= 75, `Expected passing score >= 75, got ${passReport.score}`);
  assert.ok(passReport.hard_gates.every((g) => g.passed));
  const m = passReport.metrics;
  assert.deepEqual(
    [m.organic_calibration_delta, m.volume_feature_count, m.shell_layer_count],
    [0, 3, 5],
  );
  const noisyZenRoom = {
    ...room,
    style_dna: {
      arch: 'japanese' as const,
      furn: 'japanese' as const,
      mood: 'zen_daylight' as const,
      organic: 0.9,
    },
  };
  const noisyZenReport = evaluateInteriorAudit({ ...passInput, room: noisyZenRoom });
  assert.ok(
    noisyZenReport.metrics.organic_calibration_delta >= 0.79 &&
      noisyZenReport.submetrics.find((s) => s.id === 'interior.organic')!.score < 2,
  );
  const badNbt: VanillaNbtLoweringIR = {
    data_version: 3955,
    size: [10, 6, 10],
    palette: ['minecraft:air', 'minecraft:oak_planks'],
    blocks: [],
    clearance: {
      min_headroom_b: 1,
      blocked_opening_count: 1,
      passed: false,
    },
  };
  const failNbtReport = evaluateInteriorAudit({ ...passInput, nbt: badNbt });
  assert.ok(!failNbtReport.passed && failNbtReport.score <= 45);
  assert.equal(failNbtReport.metrics.min_headroom_b, circulation.min_headroom_b);
  assert.equal(failNbtReport.metrics.blocked_opening_count, circulation.blocked_opening_count);
  for (const id of ['vanilla_headroom', 'vanilla_unblocked_openings', 'vanilla_clearance']) {
    assert.equal(failNbtReport.hard_gates.find((g) => g.id === id)!.passed, false);
  }
  for (const id of ['canonical_headroom', 'unblocked_openings', 'canonical_clearance']) {
    assert.equal(failNbtReport.hard_gates.find((g) => g.id === id)!.passed, true);
  }

  const blockedIr: InteriorSubVoxelIR = {
    ...ir,
    boxes: [
      ...ir.boxes,
      box('door_blocker', [68, 16, 148], [80, 44, 158], 'spruce_planks', 'opaque', {
        semantic_tag: 'counter',
      }),
      box('floating_crate', [96, 48, 96], [112, 64, 112], 'oak_planks', 'opaque', {
        semantic_tag: 'prop',
      }),
      box('threshold_blocker', [64, 16, 128], [96, 48, 144], 'oak_planks', 'opaque', {
        semantic_tag: 'prop',
      }),
    ],
  };
  const directFail = evaluateInteriorAudit({
    ...passInput,
    ...withAuditBoxes(passInput, blockedIr.boxes),
  });
  assert.ok(
    !directFail.passed &&
      directFail.metrics.blocked_opening_count >= 1 &&
      directFail.metrics.floating_block_count >= 1 &&
      directFail.metrics.clear_path_ratio === 0,
  );

  const cleanNbt = {
    ...badNbt,
    clearance: { min_headroom_b: 2, blocked_opening_count: 0, passed: true },
  };
  // A low mezzanine over the doorway is excluded from the reachable grid, not scanned afterward.
  const lowSoffit = withAuditBoxes(passInput, [
    ...ir.boxes,
    box('low_mez', [64, 44, 128], [96, 48, 144], 'oak_planks', 'opaque', {
      semantic_tag: 'volume_mezzanine',
    }),
  ]);
  const soffitFail = evaluateInteriorAudit({ ...lowSoffit, nbt: cleanNbt });
  assert.equal(lowSoffit.circulation.clear_path_cells.length, 0);
  assert.equal(lowSoffit.circulation.blocked_opening_count, 1);
  assert.equal(lowSoffit.circulation.min_headroom_b, 1.75);
  assert.equal(soffitFail.metrics.min_headroom_b, lowSoffit.circulation.min_headroom_b);
  assert.equal(soffitFail.metrics.blocked_opening_count, 1);
  assert.equal(soffitFail.passed, false);
  for (const id of ['canonical_headroom', 'unblocked_openings', 'canonical_clearance']) {
    assert.equal(soffitFail.hard_gates.find((g) => g.id === id)!.passed, false);
  }
  assert.equal(soffitFail.hard_gates.find((g) => g.id === 'vanilla_clearance')!.passed, true);

  // Vanilla lowering drops opaque props. A window obstruction still fails canonical clearance.
  const obstructedWindow = withAuditBoxes(passInput, [
    ...ir.boxes,
    box('window_blocker', [64, 32, 16], [80, 64, 32], 'oak_planks'),
  ]);
  const windowNbt = lowerInteriorToVanillaNbt(room, obstructedWindow.ir);
  assert.equal(windowNbt.clearance.passed, true);
  const windowFail = evaluateInteriorAudit({ ...obstructedWindow, nbt: windowNbt });
  assert.equal(obstructedWindow.circulation.blocked_opening_count, 1);
  assert.equal(windowFail.metrics.blocked_opening_count, 1);
  assert.equal(windowFail.hard_gates.find((g) => g.id === 'unblocked_openings')!.passed, false);
  assert.equal(
    windowFail.hard_gates.find((g) => g.id === 'vanilla_unblocked_openings')!.passed,
    true,
  );
  assert.equal(windowFail.passed, false);
};

const testContactAoPropagationAndOversizedPropRejection = (): void => {
  const makeAoSrc = (ao: number) =>
    `ashfox 1 structure ao_room { size = (9b, 7b, 9b); palette { oak = "minecraft:oak_planks"; door = "minecraft:oak_door[facing=north,half=lower,hinge=left,open=false]"; } floor f { y = 0b; height = 5b; room r { from = (1b, 1b); size = (7b, 7b); kind = living; floor = oak; wall = oak; ceiling = oak; interior { dna { arch = rustic; organic = 0; } lighting { contact_ao_strength = ${ao}; } table tbl { at = (4, 1, 4); size = (2, 1); facing = north; } } } facade r.south { door { at = center; width = 1b; height = 2b; block = door; } } } }`;
  const compileOne = (s: string) =>
    compileStructureUnits(
      'h.ashfox',
      new Map([['h.ashfox', parseStructureSource(s, 'h.ashfox')]]),
      {},
      (_o, p) => p,
    );
  const compileAoColorAvg = (ao: number): number => {
    const p = compileOne(makeAoSrc(ao));
    const batches = new BatchStore();
    emitInteriorBakedMeshes(p.grid, batches, {}, 99);
    const cols = [...batches.values()].flatMap((b) => b.colors.toArray());
    return cols.reduce((acc, v) => acc + v, 0) / cols.length;
  };
  assert.ok(compileAoColorAvg(0) > compileAoColorAvg(0.85));
  const badSrc =
    'ashfox 1 structure x { size = (9b, 6b, 9b); floor f { y = 0b; height = 5b; room r { from = (0b, 0b); size = (9b, 9b); kind = living; interior { table huge { size = (1000000, 1000000); } } } } }';
  assert.throws(() => parseStructureSource(badSrc, 'x.ashfox'), StructureInputError);
  const hugeP = {
    id: 'h',
    kind: 'table',
    at: [2, 1, 2],
    size: [1e6, 1e6],
    facing: 'north',
  } as const;
  assert.equal(propFitsBounds(hugeP, 2, 2, { x0: 1, x1: 8, z0: 1, z1: 8 }), false);
  const repTbl = (s: string) =>
    compileOne(
      makeAoSrc(0.4).replace('table tbl { at = (4, 1, 4); size = (2, 1); facing = north; }', s),
    );
  assert.equal(
    repTbl(
      'fireplace hearth { at = (2, 1, 2); facing = south; }',
    ).grid.interiors![0]!.playable_meta.hooks.filter((h) => h.kind === 'audio_emitter').length,
    1,
  );
  const [h0, h90] = [0, 90].map((d) =>
    repTbl(
      `holo_screen scr { at = (4, 1, 4); size = (3, 1); facing = north; rotation_deg = ${d}; }`,
    ),
  );
  assert.notDeepEqual(h0!.grid.interiors![0]!.ir.boxes, h90!.grid.interiors![0]!.ir.boxes);
  assert.ok(h0!.bakedMesh.instances.every((i) => !('lightRgb' in i)));
  const lids = new Set(h0!.playableMeta.lights.map((l) => l.id));
  const tids = h0!.grid
    .interiors![0]!.playable_meta.hooks.filter((h) => h.kind === 'toggle_light')
    .map((h) => h.light_id);
  assert.ok(
    tids.length >= 3 && tids.every((id) => lids.has(id)) && new Set(tids).size === tids.length,
  );
};

// Preserve the CW residual sign, wraparound, and original half-quarter tie behavior.
for (const [facing, expected] of [
  ['north', [0, 270, 180, 90, 90, 0, 0, 270, 90, 90, 0]],
  ['east', [270, 180, 90, 0, 0, 270, 270, 180, 0, 0, 270]],
  ['south', [180, 90, 0, 270, 270, 180, 180, 90, 270, 270, 180]],
  ['west', [90, 0, 270, 180, 180, 90, 90, 0, 180, 180, 90]],
] as const) {
  const residuals = [0, 90, 180, 270, -90, 44, 45, 46, -45, -46, 360];
  assert.deepEqual(
    residuals.map((yaw) => northForwardInstanceYaw(facing, yaw)),
    expected,
  );
}

testSubVoxelContactAoOnly();
testRotatedCasterContactAoBounds();
testSunShaftsPanesAndPlayableHooks();
testInteriorAuditPassAndFailureGates();
testContactAoPropagationAndOversizedPropRejection();
