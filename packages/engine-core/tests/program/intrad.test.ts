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
  bakeSubVoxelColors0,
  computeInteriorRadiosity,
  computeRadiosityColorContrast,
  defaultRadiosityConfig,
  sampleRadiosityAt16,
} from '../../src/compiler/structure/interior/radiosity';
import { emitPlayableInteriorMeta } from '../../src/compiler/structure/interior/metaHooks';
import {
  buildSunShaftMeshPrimitives,
  defaultSunShaftConfig,
  generateInteriorSunShafts,
  generateTranslucentWindowPanes,
} from '../../src/compiler/structure/interior/sunShaft';
import { propFitsBounds } from '../../src/compiler/structure/interior/zoneRect';
import {
  emitInteriorBakedMeshes,
  mountInstanceRotation,
} from '../../src/compiler/structure/interior/mesh';
import { BatchStore } from '../../src/compiler/structure/mesh/batch';
import { compileStructureUnits, parseStructureSource } from '../../src/index';
import { StructureInputError, type IntVec3 } from '../../src/project/structure/contract';

const box = (
  id: string,
  from_16: readonly [number, number, number],
  to_16: readonly [number, number, number],
  tile_id: string,
  layer: SubVoxelBoxIR['layer'] = 'opaque',
  extra?: Partial<SubVoxelBoxIR>,
): SubVoxelBoxIR => ({ id, from_16, to_16, tile_id, layer, ...extra });

const buildClearPath = (x0: number, x1: number, z0: number, z1: number, y: number): IntVec3[] => {
  const cells: IntVec3[] = [];
  for (let z = z0; z <= z1; z += 1) {
    for (let x = x0; x <= x1; x += 1) cells.push([x, y, z]);
  }
  return cells;
};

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
    clear_path_cells: buildClearPath(1, 8, 1, 8, 1),
    corbel_blocked_cells: [],
  };
};

const testTwoBounceRadiosityAndPerformance = (): void => {
  const room = makeTavernRoom();
  const ir = makeTavernIr();
  const b1 = computeInteriorRadiosity(room, ir, { bounces: 1 }, [0.2, -0.75, 0.63]);
  const t0 = performance.now();
  const b2 = computeInteriorRadiosity(room, ir, { bounces: 2 }, [0.2, -0.75, 0.63]);
  const computeMs = performance.now() - t0;
  const b2Repeat = computeInteriorRadiosity(room, ir, { bounces: 2 }, [0.2, -0.75, 0.63]);

  // The 3ms budget holds on the quiet main-branch bench; shared PR runners get a regression guard.
  const budgetMs = process.env.ASHFOX_FULL_BENCH === '1' ? 3 : 100;
  assert.ok(computeMs < budgetMs, `Expected < ${budgetMs}ms radiosity compute, got ${computeMs}ms`);
  for (const k of ['bounce_r', 'bounce_g', 'bounce_b', 'sun_patch_r', 'contact_ao'] as const)
    assert.deepEqual(b2[k], b2Repeat[k]);

  const [w, _h, d] = b2.size;
  const wallIdx = (2 * d + 3) * w + 1;
  assert.ok(b2.bounce_r[wallIdx]! > b2.bounce_b[wallIdx]!);
  let [sumB1, sumB2] = [0, 0];
  for (let i = 0; i < b2.bounce_r.length; i += 1) {
    sumB1 += b1.bounce_r[i]! + b1.bounce_g[i]! + b1.bounce_b[i]!;
    sumB2 += b2.bounce_r[i]! + b2.bounce_g[i]! + b2.bounce_b[i]!;
  }
  assert.ok(sumB2 > sumB1 && computeRadiosityColorContrast(b2) > 0.15);
  const neonIr: InteriorSubVoxelIR = {
    ...ir,
    boxes: [
      ...ir.boxes,
      box('cyan_console', [32, 16, 112], [48, 32, 128], 'neon_panel', 'emissive', {
        semantic_tag: 'neon',
        color_tint: '#30ebff',
      }),
    ],
  };
  const neonField = computeInteriorRadiosity(room, neonIr, defaultRadiosityConfig('cyber_neon'));
  const neonWall = sampleRadiosityAt16(neonField, room.bounds_from, 16, 24, 116);
  assert.ok(neonWall[2] > neonWall[0]);
  const colors0 = bakeSubVoxelColors0(room, ir, b2);
  assert.ok(colors0.size === ir.boxes.length && colors0.get('floor_4_2')!.length === 72);
  const rBox = (id: string, rotation_y_deg: number) =>
    box(id, [24, 24, 88], [72, 32, 104], 'oak_planks', 'opaque', {
      rotation_y_deg,
      pivot_16: [48, 24, 96],
    });
  const yawCols = bakeSubVoxelColors0(
    room,
    { ...neonIr, boxes: [...neonIr.boxes, rBox('r_0', 0), rBox('r_90', 90)] },
    neonField,
  );
  assert.notDeepEqual(yawCols.get('r_0'), yawCols.get('r_90'));
  const [u255, u0] = [new Uint8Array([255]), new Uint8Array([0])];
  const cstF = {
    size: [1, 1, 1] as const,
    bounce_r: u255,
    bounce_g: u255,
    bounce_b: u255,
    sun_patch_r: u0,
    sun_patch_g: u0,
    sun_patch_b: u0,
    contact_ao: u255,
  };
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
    bakeSubVoxelColors0(room, { ...ir, boxes: [fTile, mkCst(deg)] }, cstF, {
      contact_ao_strength: 0.8,
    })
      .get('fl')!
      .reduce((a, b) => a + b, 0);
  assert.ok(aoRot(90) > aoRot(0));
};

const testStainedGlassAndSubVoxelContactAo = (): void => {
  const room = makeTavernRoom(0.75, '#e82e4a');
  const ir = makeTavernIr();
  const field = computeInteriorRadiosity(
    room,
    ir,
    { bounces: 2, stained_glass_boost: 1.3 },
    [0, -0.7, 0.71],
  );
  let maxRedPatchDiff = 0;
  for (let i = 0; i < field.sun_patch_r.length; i += 1) {
    maxRedPatchDiff = Math.max(maxRedPatchDiff, field.sun_patch_r[i]! - field.sun_patch_b[i]!);
  }
  assert.ok(maxRedPatchDiff > 40);
  const [w, _h, d] = field.size;
  assert.ok(
    field.contact_ao[(1 * d + 4) * w + 4]! < 230 && field.contact_ao[(1 * d + 6) * w + 6]! === 255,
  );
  const legFloorTop = bakeSubVoxelColors0(room, ir, field).get('floor_4_4')!;
  assert.ok(legFloorTop[48 + 9]! < legFloorTop[48 + 3]!);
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
  const mesh = buildSunShaftMeshPrimitives(shafts);
  assert.deepEqual(
    [mesh.doubleSided, mesh.alphaMode, mesh.positions.length, mesh.colors.length],
    [true, 'BLEND', 24, 32],
  );
  const panes = generateTranslucentWindowPanes(room);
  assert.equal(panes.length, 2);
  assert.ok(
    panes.every(
      (p) => p.double_sided && p.box.layer === 'translucent' && p.alpha > 0 && p.alpha < 1,
    ),
  );

  const playable = emitPlayableInteriorMeta(room, ir);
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
    props: [{ id: 'cushions_1', kind: 'cushions', at: [4, 1, 4], facing: 'north', seat_count: 4 }],
    stories: [
      {
        id: 'tea',
        kind: 'tea_ceremony',
        on_target: 'low_table',
        surface_y_16: 22,
        center_xz_16: [64, 64],
        facing: 'north',
      },
    ],
  };
  const ryokanMeta = emitPlayableInteriorMeta(ryokan, ir);
  assert.ok(
    ryokanMeta.hooks.some((h) => h.kind === 'slide') &&
      ryokanMeta.hooks.some((h) => h.kind === 'audio_emitter' && h.cue_kind === 'chime'),
  );
};

const testInteriorAuditPassAndFailureGates = (): void => {
  const room = makeTavernRoom(0.75, '#f59e42');
  const ir = makeTavernIr();
  const radiosity = computeInteriorRadiosity(room, ir);
  const sunShafts = generateInteriorSunShafts(room);
  const playableMeta = emitPlayableInteriorMeta(room, ir);
  const passInput: InteriorAuditInput = { room, ir, radiosity, sunShafts, playableMeta };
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
      floating_block_count: 2,
      blocked_opening_count: 1,
      passed: false,
    },
  };
  const failNbtReport = evaluateInteriorAudit({ ...passInput, nbt: badNbt });
  assert.ok(!failNbtReport.passed && failNbtReport.score <= 45);
  for (const id of ['vanilla_headroom', 'no_floating_blocks', 'unblocked_openings']) {
    assert.equal(failNbtReport.hard_gates.find((g) => g.id === id)!.passed, false);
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
    ],
    clear_path_cells: [],
  };
  const directFail = evaluateInteriorAudit({ ...passInput, ir: blockedIr });
  assert.ok(
    !directFail.passed &&
      directFail.metrics.blocked_opening_count >= 1 &&
      directFail.metrics.floating_block_count >= 1 &&
      directFail.metrics.clear_path_ratio === 0,
  );
  const lowSoffitIr: InteriorSubVoxelIR = {
    ...ir,
    boxes: [
      ...ir.boxes,
      box('low_mez', [16, 44, 16], [128, 48, 80], 'oak_planks', 'opaque', {
        semantic_tag: 'volume_mezzanine',
      }),
    ],
  };
  const okClr = {
    min_headroom_b: 2,
    floating_block_count: 0,
    blocked_opening_count: 0,
    passed: true,
  };
  const soffitFail = evaluateInteriorAudit({
    ...passInput,
    ir: lowSoffitIr,
    nbt: { ...badNbt, clearance: okClr },
  });
  assert.ok(
    soffitFail.metrics.min_headroom_b === 1.75 &&
      !soffitFail.passed &&
      !soffitFail.hard_gates.find((g) => g.id === 'vanilla_headroom')?.passed,
  );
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
  assert.deepEqual(
    [mountInstanceRotation('north', 90), mountInstanceRotation('east', 90)],
    [270, 180],
  );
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
  assert.notDeepEqual(
    h0!.grid.interiors![0]!.radiosity.bounce_b,
    h90!.grid.interiors![0]!.radiosity.bounce_b,
  );
  const lids = new Set(h0!.playableMeta.lights.map((l) => l.id));
  const tids = h0!.grid
    .interiors![0]!.playable_meta.hooks.filter((h) => h.kind === 'toggle_light')
    .map((h) => h.light_id);
  assert.ok(
    tids.length >= 3 && tids.every((id) => lids.has(id)) && new Set(tids).size === tids.length,
  );
};

testTwoBounceRadiosityAndPerformance();
testStainedGlassAndSubVoxelContactAo();
testSunShaftsPanesAndPlayableHooks();
testInteriorAuditPassAndFailureGates();
testContactAoPropagationAndOversizedPropRejection();
