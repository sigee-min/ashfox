import { compileFurnishedRoom } from '../support/camera';
import { testStructureCatalog } from '../support/look';
import { boxProfile } from '../support/interior';
import assert from 'node:assert/strict';
import { evaluateInteriorAudit } from '../../src/compiler/structure/interior/audit';
import { emitInteriorBakedMeshes } from '../../src/compiler/structure/interior/mesh';
import { propFitsBounds } from '../../src/compiler/structure/interior/propFootprint';
import { BatchStore } from '../../src/compiler/structure/mesh/batch';
import { parseStructureSource } from '../../src/index';
import { StructureInputError } from '../../src/project/structure/contract';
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
import { emitPlayableInteriorMeta } from '../../src/compiler/structure/interior/hooksBridge';
import { lowerInteriorToVanillaNbt } from '../../src/compiler/structure/interior/nbtLower';
import {
  generateInteriorSunShafts,
  generateTranslucentWindowPanes,
} from '../../src/compiler/structure/interior/sunShaft';
import { northForwardInstanceYaw } from '../../src/compiler/structure/gridQuery';
import type { IntVec3 } from '../../src/project/structure/contract';
import { snapshotOf, solidsOf, solveRoom } from '../support/interior';
import { makeRadianceRoom as makeTavernRoom } from '../support/volumeRooms';
type InteriorAuditInput = Parameters<typeof evaluateInteriorAudit>[1];

const box = (
  id: string,
  from_16: readonly [number, number, number],
  to_16: readonly [number, number, number],
  tile_id: string,
  layer: SubVoxelBoxIR['layer'] = 'opaque',
  extra?: Partial<SubVoxelBoxIR>,
): SubVoxelBoxIR => ({
  id,
  from_16,
  to_16,
  tile_id,
  layer,
  collides: true,
  lightSource: layer === 'emissive',
  contactShade: false,
  ...extra,
});

const makeTavernIr = (): InteriorSubVoxelIR => {
  const ob = (id: string, f: IntVec3, t: IntVec3, tl: string, tag: string, contact_ao?: number) =>
    box(id, f, t, tl, 'opaque', {
      semantic_tag: tag,
      contactShade: contact_ao !== undefined,
      ...(contact_ao ? { contact_ao } : {}),
    });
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
  const strength = resolveContactAoStrength(testStructureCatalog, room.style_dna.mood);
  assert.equal(strength, 0.45);
  assert.equal(resolveContactAoStrength(testStructureCatalog, room.style_dna.mood, 0.8), 0.8);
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
      contactShade: true,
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
      contactShade: true,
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

const testLowWindowShafts = (): void => {
  const room: InteriorRoomInput = {
    ...makeTavernRoom(),
    openings: [{ id: 'low', kind: 'window', wall: 'north', from: [3, 1, 0], to: [5, 1, 0] }],
  };
  const shafts = generateInteriorSunShafts(testStructureCatalog, room);
  assert.equal(shafts.length, 2);
  for (const [index, shaft] of shafts.entries()) {
    // Both slices reach the floor before 1.2 blocks along the default north-window ray.
    const drop = 1.5 + index * 0.25 - 1.02;
    const [x, y, z] = shaft.floor_patch_center;
    assert.ok(Math.abs(x - (4.5 + (drop * 0.12) / 0.72)) < 1e-9);
    assert.equal(y, 1.02);
    assert.ok(Math.abs(z - (0.85 + (drop * 0.77) / 0.72)) < 1e-9);
    const [, , left, right] = shaft.corners;
    assert.equal(left[1], y);
    assert.equal(right[1], y);
    assert.ok(Math.abs((left[0] + right[0]) / 2 - x) < 1e-9);
    assert.ok(Math.abs((left[2] + right[2]) / 2 - z) < 1e-9);
  }
  const [short] = generateInteriorSunShafts(testStructureCatalog, room, { shaft_length_b: 0.25 });
  assert.ok(short!.corners[2][1] > 1.02);
  assert.deepEqual(short!.floor_patch_center, shafts[0]!.floor_patch_center);
};

const testSunShaftsPanesAndPlayableHooks = (): void => {
  const room = makeTavernRoom();
  const ir = makeTavernIr();
  const shafts = generateInteriorSunShafts(testStructureCatalog, room, {
    sun_dir: [0.1, -0.72, 0.68],
  });
  assert.deepEqual([shafts.length, shafts[0]!.opening_id], [2, 'north_win']);
  assert.ok(
    shafts[0]!.alpha_top > shafts[0]!.alpha_bottom &&
      Math.abs(shafts[0]!.floor_patch_center[1] - 1.02) < 0.01,
  );
  assert.ok(
    shafts.every((s) => !('color' in s)),
    'sunlit-opening hints carry no baked light colour',
  );
  const panes = generateTranslucentWindowPanes(room, 'glass');
  assert.equal(panes.length, 2);
  assert.ok(
    panes.every(
      (p) => p.double_sided && p.box.layer === 'translucent' && p.alpha > 0 && p.alpha < 1,
    ),
  );

  const playable = emitPlayableInteriorMeta(
    testStructureCatalog,
    room,
    ir,
    solveRoom(room).hooks,
    'timber_room',
  );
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
        doorway_at: 4,
        doorway_width: 2,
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
    props: [
      {
        id: 'cushions_1',
        asset_alias: 'floor',
        profile: boxProfile(1, 3 / 16),
        at: [4, 1, 4],
        facing: 'north',
      },
    ],
    stories: [
      {
        id: 'tea',
        kind: 'tavern_meal',
        on_target: 'low_table',
        surface_y_16: 22,
        center_xz_16: [64, 64],
        facing: 'north',
        facing_source: 'authored',
      },
    ],
  };
  const ryokanMeta = emitPlayableInteriorMeta(
    testStructureCatalog,
    ryokan,
    ir,
    solveRoom(ryokan).hooks,
    'timber_room',
  );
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
  const sunShafts = generateInteriorSunShafts(testStructureCatalog, room);
  const playableMeta = emitPlayableInteriorMeta(
    testStructureCatalog,
    room,
    ir,
    solveRoom(room).hooks,
    'timber_room',
  );
  const circulation = snapshotOf(room, ir.boxes);
  const passInput: InteriorAuditInput = {
    room,
    ir,
    circulation,
    solids: solidsOf(room),
    sunShafts,
    playableMeta,
  };
  const passReport = evaluateInteriorAudit(testStructureCatalog, passInput);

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
  const noisyZenReport = evaluateInteriorAudit(testStructureCatalog, {
    ...passInput,
    room: noisyZenRoom,
  });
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
  const failNbtReport = evaluateInteriorAudit(testStructureCatalog, { ...passInput, nbt: badNbt });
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
  const directFail = evaluateInteriorAudit(testStructureCatalog, {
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
      fixture: 'deck',
      semantic_tag: 'volume_mezzanine',
    }),
  ]);
  const soffitFail = evaluateInteriorAudit(testStructureCatalog, { ...lowSoffit, nbt: cleanNbt });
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
  const windowNbt = lowerInteriorToVanillaNbt(testStructureCatalog, room, obstructedWindow.ir);
  assert.equal(windowNbt.clearance.passed, true);
  const windowFail = evaluateInteriorAudit(testStructureCatalog, {
    ...obstructedWindow,
    nbt: windowNbt,
  });
  assert.equal(obstructedWindow.circulation.blocked_opening_count, 1);
  assert.equal(windowFail.metrics.blocked_opening_count, 1);
  assert.equal(windowFail.hard_gates.find((g) => g.id === 'unblocked_openings')!.passed, false);
  assert.equal(
    windowFail.hard_gates.find((g) => g.id === 'vanilla_unblocked_openings')!.passed,
    true,
  );
  assert.equal(windowFail.passed, false);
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
testLowWindowShafts();
testSunShaftsPanesAndPlayableHooks();
testInteriorAuditPassAndFailureGates();

// Contact AO propagation into baked vertex colors, oversized prop rejection, audio & toggle-light mounts.
{
  const makeAoSrc = (ao: number) =>
    `ashfox 1 structure ao_room { import "std/asset/furniture/spruce_dining_table" as desk; size = (9b, 7b, 9b); palette { oak = oak_planks; door = oak_door(facing = north, half = lower, hinge = left, open = false); } floor f { at = 0b; height = 5b; room r { from = (1b, 1b); size = (7b, 7b); kind = living; floor = oak; wall = oak; ceiling = oak; interior { dna { arch = rustic; organic = 0; } lighting { contact_ao_strength = ${ao}; } place tbl { asset = desk; at = (4, 1, 4); facing = north; } } } facade r.south { door { at = center; size = (1b, 2b); block = door; } } } }`;
  const compileAoColorAvg = (ao: number): number => {
    const p = compileFurnishedRoom('ao_room', makeAoSrc(ao));
    const batches = new BatchStore();
    emitInteriorBakedMeshes(p.grid, batches, p.customModels, 99);
    const cols = [...batches.values()].flatMap((b) => b.colors.toArray());
    return cols.reduce((acc, v) => acc + v, 0) / cols.length;
  };
  assert.ok(compileAoColorAvg(0) > compileAoColorAvg(0.85));
  assert.throws(
    () =>
      parseStructureSource(
        'ashfox 1 structure x { size = (9b, 6b, 9b); floor f { at = 0b; height = 5b; room r { from = (0b, 0b); size = (9b, 9b); kind = living; interior { place huge { asset=desk; size = (1000000, 1000000); } } } } }',
        'x.ashfox',
      ),
    StructureInputError,
  );
  assert.equal(
    propFitsBounds(
      { id: 'h', asset_alias: 'desk', at: [2, 1, 2], size: [1e6, 1e6], facing: 'north' },
      2,
      2,
      { x0: 1, x1: 8, z0: 1, z1: 8 },
    ),
    false,
  );
  const stove = compileFurnishedRoom(
    'ao_room',
    makeAoSrc(0.4)
      .replace('spruce_dining_table" as desk;', 'basalt_stove" as stove;')
      .replace(
        'place tbl { asset = desk; at = (4, 1, 4); facing = north; }',
        'place hearth { asset = stove; at = (2,1,2); facing=south; }',
      ),
  );
  assert.equal(
    stove.grid.interiors![0]!.playable_meta.hooks.filter(
      (h) => h.kind === 'audio_emitter' && h.cue_kind === 'fire_loop',
    ).length,
    1,
  );
  const [h0, h90] = [0, 90].map((d) =>
    compileFurnishedRoom(
      'ao_room',
      makeAoSrc(0.4)
        .replace('spruce_dining_table" as desk;', 'holo_screen" as screen;')
        .replace(
          'place tbl { asset = desk; at = (4, 1, 4); facing = north; }',
          `place scr { asset = screen; at = (4, 1, 4); facing = north; rotate = ${d}; }`,
        ),
    ),
  );
  assert.notDeepEqual(
    h0!.grid.interiors![0]!.custom_mounts,
    h90!.grid.interiors![0]!.custom_mounts,
  );
  assert.notDeepEqual(h0!.playableMeta.lights, h90!.playableMeta.lights);
  assert.ok(h0!.bakedMesh.instances.every((i) => !('lightRgb' in i)));
  const lids = new Set(h0!.playableMeta.lights.map((l) => l.id));
  const tids = h0!.grid
    .interiors![0]!.playable_meta.hooks.filter((h) => h.kind === 'toggle_light')
    .map((h) => h.light_id);
  assert.ok(
    tids.length >= 3 && tids.every((id) => lids.has(id)) && new Set(tids).size === tids.length,
  );
}
