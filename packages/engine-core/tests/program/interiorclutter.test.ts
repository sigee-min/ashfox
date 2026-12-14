import assert from 'node:assert/strict';
import {
  STYLE_DNA_MOODS,
  SUBVOXEL_UNITS_PER_BLOCK,
  type InteriorPropSpec,
  type InteriorRoomInput,
  type StyleDna,
  type StyleDnaArch,
} from '../../src/compiler/structure/interior/contract';
import { evaluateInteriorAudit } from '../../src/compiler/structure/interior/audit';
import { compileRoomSurfaceClutter } from '../../src/compiler/structure/interior/clutter';
import { emitPlayableInteriorMeta } from '../../src/compiler/structure/interior/metaHooks';
import { compileInteriorProp } from '../../src/compiler/structure/interior/props';
import { compileInteriorProps } from '../../src/compiler/structure/interior/propBatch';
import { moodEmissivePalette } from '../../src/compiler/structure/interior/propsGeo';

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
  architecture: {
    floor_pattern: 'plank',
    baseboard: style_dna.arch === 'scifi' ? 'led_strip' : 'stone_plinth',
    wainscot: style_dna.arch === 'modern' ? 'none' : 'paneled',
    molding: style_dna.arch === 'modern' ? 'strip_light' : 'timber_cornice',
    ceiling: style_dna.arch === 'modern' || style_dna.arch === 'scifi' ? 'coffered' : 'beamed',
  },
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
  const sunShafts = generateInteriorSunShafts(solved.resolved_room);
  const meta = emitPlayableInteriorMeta(solved.resolved_room, ir, solved.hooks, 'timber_room');
  const audit = evaluateInteriorAudit({
    room: solved.resolved_room,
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
      kind: 'table',
      at: [3, 1, 3],
      size: [2, 1],
      facing: 'south',
    },
    {
      id: 'bare_tbl',
      kind: 'table',
      at: [7, 1, 3],
      size: [2, 1],
      facing: 'south',
    },
    {
      id: 'bare_low',
      kind: 'low_table',
      at: [3, 1, 6],
      size: [2, 1],
      facing: 'south',
    },
    {
      id: 'bare_ctr',
      kind: 'counter',
      at: [1, 1, 8],
      size: [2, 1],
      facing: 'east',
    },
    {
      id: 'bare_lctr',
      kind: 'l_counter',
      at: [8, 1, 6],
      size: [2, 2],
      facing: 'west',
    },
    {
      id: 'bare_ns',
      kind: 'nightstand',
      at: [1, 1, 1],
      size: [1, 1],
      facing: 'south',
    },
    {
      id: 'bare_cab',
      kind: 'cabinet',
      at: [10, 1, 1],
      size: [1, 1],
      facing: 'south',
    },
    {
      id: 'bare_shf',
      kind: 'shelving',
      at: [5, 1, 1],
      size: [2, 1],
      facing: 'south',
    },
    {
      id: 'ws_wall',
      kind: 'shelving',
      mount_on: 'wall',
      at: [7, 2, 1],
      size: [2, 1],
      facing: 'south',
    },
    {
      id: 'bare_fp',
      kind: 'fireplace',
      at: [9, 1, 1],
      size: [2, 1],
      facing: 'south',
    },
    {
      id: 'bare_term',
      kind: 'terminal',
      at: [1, 1, 4],
      size: [2, 1],
      facing: 'east',
    },
    { id: 'sit_ch', kind: 'chair', at: [3, 1, 4], facing: 'north' },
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
  for (const bareId of [
    'bare_tbl',
    'bare_low',
    'bare_ctr',
    'bare_lctr',
    'bare_ns',
    'bare_cab',
    'bare_shf',
    'ws_wall',
    'bare_fp',
    'bare_term',
  ]) {
    const cBoxes = ir.boxes.filter((b) => b.id.startsWith(`${bareId}:clutter_`));
    assert.ok(cBoxes.length > 0, `expected clutter boxes on bare surface ${bareId}`);
    const minY = Math.min(...cBoxes.map((b) => b.from_16[1]));
    const placed = solved.placed_props.find((p) => p.id === bareId)!;
    const spec = solved.resolved_room.props!.find((p) => p.id === bareId)!;
    const [wB, dB] = spec.size ?? [1, 1];
    const [rw, rd] = spec.facing === 'east' || spec.facing === 'west' ? [dB, wB] : [wB, dB];
    const [px0, pz0] = [spec.at[0] * 16, spec.at[2] * 16];
    const [px1, pz1] = [px0 + rw * 16, pz0 + rd * 16];
    assert.ok(
      Math.abs(minY - placed.surface_y_16) <= 0.25,
      `clutter on ${bareId} minY=${minY} must seat within 0.25 of surface_y_16=${placed.surface_y_16}`,
    );
    for (const cb of cBoxes) {
      assert.ok(
        cb.from_16[0] >= px0 - 0.01 &&
          cb.to_16[0] <= px1 + 0.01 &&
          cb.from_16[2] >= pz0 - 0.01 &&
          cb.to_16[2] <= pz1 + 0.01,
        `clutter box ${cb.id} must remain strictly inside ${bareId} footprint`,
      );
    }
  }
};

const testStyleDiversityAndOrganicScaling = (): void => {
  const styles: readonly StyleDnaArch[] = [
    'rustic',
    'modern',
    'scifi',
    'japanese',
    'gothic',
    'industrial',
    'desert',
    'nordic',
  ];
  const tagSets = new Map<StyleDnaArch, Set<string>>();
  for (const arch of styles) {
    const dna: StyleDna = {
      arch,
      furn: arch,
      mood: 'minimal_bright',
      organic: 0.6,
    };
    const props: readonly InteriorPropSpec[] = [
      { id: 't1', kind: 'table', at: [3, 1, 3], size: [2, 1], facing: 'south' },
      {
        id: 't2',
        kind: 'terminal',
        at: [7, 1, 3],
        size: [2, 1],
        facing: 'south',
      },
    ];
    const compiled = compileInteriorProps(props, dna, 42);
    const clutterA = compileRoomSurfaceClutter(props, compiled.surface_y_map, [], dna, 42);
    const clutterB = compileRoomSurfaceClutter(props, compiled.surface_y_map, [], dna, 42);
    assert.deepEqual(clutterA, clutterB, 'clutter must be deterministic for same seed');
    assert.ok(clutterA.length > 0);
    tagSets.set(arch, new Set(clutterA.map((b) => b.semantic_tag ?? '')));
  }
  assert.notDeepEqual([...tagSets.get('rustic')!], [...tagSets.get('scifi')!]);
  assert.notDeepEqual([...tagSets.get('modern')!], [...tagSets.get('japanese')!]);
  assert.notDeepEqual([...tagSets.get('gothic')!], [...tagSets.get('desert')!]);

  const props: readonly InteriorPropSpec[] = [
    {
      id: 't_org',
      kind: 'table',
      at: [3, 1, 3],
      size: [2, 1],
      facing: 'south',
    },
  ];
  const zeroDna: StyleDna = {
    arch: 'japanese',
    furn: 'japanese',
    mood: 'zen_daylight',
    organic: 0,
  };
  const highDna: StyleDna = {
    arch: 'rustic',
    furn: 'rustic',
    mood: 'warm_hearth',
    organic: 0.9,
  };
  const zeroClutter = compileRoomSurfaceClutter(
    props,
    compileInteriorProps(props, zeroDna, 7).surface_y_map,
    [],
    zeroDna,
    7,
  );
  const highClutter = compileRoomSurfaceClutter(
    props,
    compileInteriorProps(props, highDna, 7).surface_y_map,
    [],
    highDna,
    7,
  );
  assert.ok(zeroClutter.every((b) => b.rotation_y_deg === undefined));
  assert.ok(highClutter.some((b) => Math.abs(b.rotation_y_deg ?? 0) > 0.1));
  assert.ok(highClutter.length > zeroClutter.length);
};

const testMoodEmissivesAndShellWallFinishing = (): void => {
  const seenLampColors = new Set<string>();
  const seenEmberColors = new Set<string>();
  for (const mood of STYLE_DNA_MOODS) {
    const dna: StyleDna = {
      arch: 'modern',
      furn: 'modern',
      mood,
      organic: 0.2,
    };
    const pal = moodEmissivePalette(mood);
    seenLampColors.add(pal.lamp);
    seenEmberColors.add(pal.ember);
    const room = makeRoom(dna, [
      {
        id: 'fp',
        kind: 'fireplace',
        at: [2, 1, 1],
        size: [2, 1],
        facing: 'south',
      },
      {
        id: 'ns',
        kind: 'nightstand',
        at: [6, 1, 1],
        size: [1, 1],
        facing: 'south',
      },
    ]);
    const { shell, ir, audit } = auditSolvedRoom(room);
    assert.equal(
      audit.hard_gates.every((g) => g.passed),
      true,
      `mood ${mood} failed hard gates`,
    );
    assert.ok(
      ir.boxes.some((b) => b.semantic_tag === 'wall_sconce' && b.color_tint === pal.lamp),
      `expected wall_sconce with mood lamp tint for ${mood}`,
    );
    assert.ok(
      shell.boxes.some(
        (b) => b.semantic_tag === 'ceiling_coffered_cove' && b.color_tint === pal.strip,
      ),
      `expected coffered light cove with mood strip tint for ${mood}`,
    );
    assert.ok(
      ir.boxes.some((b) => b.id.includes(':embers:') && b.color_tint === pal.ember),
      `expected fireplace embers with mood ember tint for ${mood}`,
    );
  }
  assert.equal(seenLampColors.size, STYLE_DNA_MOODS.length);
  assert.ok(seenEmberColors.size >= 4);

  const shellRoom = makeRoom(
    { arch: 'rustic', furn: 'rustic', mood: 'warm_hearth', organic: 0.5 },
    [{ id: 't', kind: 'table', at: [5, 1, 5], size: [2, 1], facing: 'south' }],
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
  const advAudit = evaluateInteriorAudit({
    room: shellRoom,
    ir: advIr,
    circulation,
    solids: solidsOf(shellRoom),
    sunShafts: [],
    playableMeta: emitPlayableInteriorMeta(shellRoom, advIr, [], 'timber_room'),
  });
  assert.equal(advAudit.metrics.floating_block_count, 1);
};

const testHeroFurnitureSilhouettes = (): void => {
  const dna: StyleDna = {
    arch: 'rustic',
    furn: 'rustic',
    mood: 'warm_hearth',
    organic: 0.2,
  };
  const bed = compileInteriorProp(
    { id: 'b', kind: 'bed', at: [2, 1, 2], size: [2, 2], facing: 'south' },
    dna,
    1,
  );
  assert.ok(bed.boxes.some((b) => b.id.includes(':duvet_fold:')));
  assert.ok(bed.boxes.some((b) => b.id.includes(':pillow_l:')));

  const sofa = compileInteriorProp(
    { id: 's', kind: 'sofa', at: [2, 1, 2], size: [2, 1], facing: 'south' },
    dna,
    1,
  );
  assert.ok(sofa.boxes.some((b) => b.id.includes(':throw_pillow_l:')));

  const chair = compileInteriorProp(
    { id: 'c', kind: 'chair', at: [2, 1, 2], facing: 'south' },
    dna,
    1,
  );
  assert.ok(chair.boxes.some((b) => b.id.includes(':splat_c:')));

  const table = compileInteriorProp(
    { id: 't', kind: 'table', at: [2, 1, 2], size: [2, 1], facing: 'south' },
    dna,
    1,
  );
  assert.ok(table.boxes.some((b) => b.id.includes(':leg_taper:')));
  assert.ok(table.boxes.some((b) => b.id.includes(':apron_n:')));

  const fp = compileInteriorProp(
    {
      id: 'f',
      kind: 'fireplace',
      at: [2, 1, 2],
      size: [2, 1],
      facing: 'south',
    },
    dna,
    1,
  );
  assert.ok(fp.boxes.some((b) => b.id.includes(':grate_rail:')));
  assert.ok(fp.boxes.some((b) => b.id.includes(':fireback_rib:')));

  const rug = compileInteriorProp(
    { id: 'r', kind: 'rug', at: [2, 1, 2], size: [2, 2], facing: 'south' },
    dna,
    1,
  );
  assert.ok(rug.boxes.some((b) => b.id.includes(':inlay_n:')));
  assert.ok(rug.boxes.some((b) => b.id.includes(':medallion_core:')));

  const term = compileInteriorProp(
    {
      id: 'tm',
      kind: 'terminal',
      at: [2, 1, 2],
      size: [2, 1],
      facing: 'south',
    },
    dna,
    1,
  );
  assert.ok(term.boxes.some((b) => b.id.includes(':hood_top:')));
  assert.ok(term.boxes.some((b) => b.id.includes(':status_strip_l:')));
};

testClutterSeatingAndStoryNonOverlap();
testStyleDiversityAndOrganicScaling();
testMoodEmissivesAndShellWallFinishing();
testHeroFurnitureSilhouettes();
console.log('ashfox interior clutter, wall finishing & mood lighting tests ok');
