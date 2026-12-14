import { testStructureCatalog } from '../support/look';
import { showcaseEntryNames } from '../support/showcasecache';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  bakeSubVoxelContactAo,
  bakeSubVoxelWarmLight,
} from '../../src/compiler/structure/interior/contactAo';
import { compileDrapery } from '../../src/compiler/structure/interior/drapery';
import { compileInteriorProp } from '../../src/compiler/structure/interior/props';
import { resolveRoomProfile } from '../../src/compiler/structure/interior/roomProfile';
import {
  buildInteriorShell,
  buildInteriorWallDecor,
} from '../../src/compiler/structure/interior/shell';
import { testStructure } from '../support/interior';
import { buildSculptedVolumes } from '../../src/compiler/structure/interior/volume';
import type { InteriorRoomInput } from '../../src/compiler/structure/interior/contract';
import { parseClosedStyleDna } from '../../src/compiler/structure/interior/styleDna';
import {
  compileStructureUnits,
  parseStructureSource,
  type StructureSourceUnit,
} from '../../src/index';

const rel = (owner: string, spec: string): string => {
  if (spec.startsWith('std/')) return spec.endsWith('.ashfox') ? spec : `${spec}.ashfox`;
  const p = path.posix.normalize(path.posix.join(path.posix.dirname(owner), spec));
  return p.endsWith('.ashfox') ? p : `${p}.ashfox`;
};

const loadAshfoxDir = (dir: string, prefix: string): Map<string, StructureSourceUnit> => {
  const map = new Map<string, StructureSourceUnit>();
  const walk = (d: string, p: string): void => {
    for (const ent of fs.readdirSync(d, { withFileTypes: true })) {
      const full = path.join(d, ent.name);
      const key = p ? `${p}/${ent.name}` : ent.name;
      if (ent.isDirectory()) walk(full, key);
      else if (ent.name.endsWith('.ashfox')) {
        try {
          map.set(key, parseStructureSource(fs.readFileSync(full, 'utf8'), key));
        } catch {
          // Non-structure asset units are skipped.
        }
      }
    }
  };
  walk(dir, prefix);
  return map;
};

const makeMastercraftRoom = (
  kind: string,
  arch: 'rustic' | 'gothic' | 'industrial',
  volumes: InteriorRoomInput['volumes'],
): InteriorRoomInput => ({
  room_id: kind === 'smithy' ? 'smithy' : 'master_room',
  kind,
  style_dna: parseClosedStyleDna({ arch, furn: arch, mood: 'warm_hearth', organic: 0.5 }),
  architecture: {
    floor_pattern: 'plank',
    baseboard: 'trim',
    wainscot: kind === 'smithy' ? 'none' : 'paneled',
    ceiling: 'beamed',
  },
  bounds_from: [0, 0, 0],
  bounds_to: [9, 5, 9],
  openings: [
    { id: 'd1', kind: 'door', wall: 'south', from: [4, 1, 9], to: [4, 2, 9], hinge: 'left' },
    { id: 'w1', kind: 'window', wall: 'east', from: [9, 2, 4], to: [9, 3, 5] },
  ],
  volumes,
  stairs: [
    {
      id: 'st_main',
      style: 'straight',
      y_from: 0,
      y_to: 4,
      facing: 'north',
      exit_facing: 'north',
      step_cells: [
        [2, 1, 6],
        [2, 2, 5],
        [2, 3, 4],
        [2, 4, 3],
      ],
      entry_cells: [[2, 1, 7]],
      exit_cells: [[2, 4, 2]],
      rail_cells: [
        [3, 1, 6],
        [3, 2, 5],
        [3, 3, 4],
      ],
    },
  ],
  seed: 42,
});

const testSculptedHearthsAndAltars = (): void => {
  const hearthRoom = makeMastercraftRoom('tavern', 'rustic', [
    {
      kind: 'alcove',
      id: 'hearth_1',
      alcove_kind: 'fireplace',
      wall: 'north',
      at_u: 2,
      width_b: 3,
      height_b: 3,
    },
  ]);
  const vols = buildSculptedVolumes(hearthRoom, new Map([['hearth_1', false]]));
  const ids = new Set(vols.boxes.map((b) => b.id));
  assert.ok(ids.has('alc_hearth_1_arm'), 'fireplace should emit hanging kettle crane arm');
  assert.ok(ids.has('alc_hearth_1_ktl'), 'fireplace should emit hanging cauldron');
  assert.ok(
    ids.has('alc_hearth_1_hd1') && ids.has('alc_hearth_1_hd3'),
    'fireplace should emit 3-tier corbelled hood',
  );
  assert.ok(
    ids.has('alc_hearth_1_cdl') && ids.has('alc_hearth_1_cdr'),
    'fireplace mantel should emit candlesticks',
  );

  const smithyRoom = makeMastercraftRoom('smithy', 'industrial', [
    {
      kind: 'alcove',
      id: 'forge_1',
      alcove_kind: 'fireplace',
      wall: 'north',
      at_u: 2,
      width_b: 3,
      height_b: 3,
    },
  ]);
  const smithyVols = buildSculptedVolumes(smithyRoom, new Map([['forge_1', false]]));
  const sIds = new Set(smithyVols.boxes.map((b) => b.id));
  assert.ok(sIds.has('alc_forge_1_blw_l'), 'smithy forge should emit leather bellows');
  assert.ok(sIds.has('alc_forge_1_coal_heap'), 'smithy forge should emit coal bunker');

  const chapelRoom = makeMastercraftRoom('hall', 'gothic', [
    {
      kind: 'alcove',
      id: 'altar_1',
      alcove_kind: 'altar',
      wall: 'east',
      at_u: 2,
      width_b: 3,
      height_b: 3,
    },
  ]);
  const altarVols = buildSculptedVolumes(chapelRoom, new Map([['altar_1', false]]));
  const aIds = new Set(altarVols.boxes.map((b) => b.id));
  assert.ok(
    aIds.has('alc_altar_1_cl') && aIds.has('alc_altar_1_ap'),
    'altar should emit linen cloth & antependium',
  );
  assert.ok(
    aIds.has('alc_altar_1_cf_l') && aIds.has('alc_altar_1_cf_r'),
    'altar should emit twin lit candelabra',
  );
};

const testArchitecturalMillworkAndProps = (): void => {
  const room = makeMastercraftRoom('living', 'rustic', []);
  const structure = testStructure(room, []);
  const shell = buildInteriorShell(room, structure, []);
  const tags = new Set(shell.boxes.map((b) => b.semantic_tag));
  assert.ok(tags.has('molding_window'), 'shell should emit recessed window sill & jamb trim');
  assert.ok(
    tags.has('molding_door'),
    'shell should emit doorway jambs, lintel, threshold & hinges',
  );
  assert.ok(
    tags.has('corner_post_pilaster'),
    'beamed ceiling should emit wall pilasters & knee braces',
  );
  assert.ok(tags.has('molding_stair'), 'staircase should emit newel posts & balusters');
  assert.ok(tags.has('molding_stair_storage'), 'staircase should emit under-stair storage nook');

  const curtains = compileDrapery({
    id: 'win_c',
    kind: 'curtains',
    on_target: 'windows',
    from_16: [16, 48, 16],
    to_16: [48, 24, 16],
    facing: 'south',
    sag_16: 2,
    tieback: true,
  });
  assert.ok(
    curtains.some((b) => b.id.includes(':fin_l')),
    'curtains should emit rod finials',
  );
  assert.ok(
    curtains.some((b) => b.id.includes(':ring_0_0')),
    'curtains should emit curtain rings',
  );

  const dna = parseClosedStyleDna({
    arch: 'gothic',
    furn: 'gothic',
    mood: 'warm_hearth',
    organic: 0.4,
  });
  const pew = compileInteriorProp(
    { id: 'pew_1', kind: 'sofa', at: [2, 1, 2], size: [3, 1], facing: 'east' },
    dna,
    7,
  );
  assert.ok(
    pew.boxes.some((b) => b.id.includes(':kneeler:')),
    'gothic sofa should render as carved church pew',
  );

  const rusticDna = parseClosedStyleDna({
    arch: 'rustic',
    furn: 'rustic',
    mood: 'warm_hearth',
    organic: 0.5,
  });
  const kegs = compileInteriorProp(
    { id: 'keg_1', kind: 'barrel_rack', at: [2, 1, 2], size: [2, 1], facing: 'south' },
    rusticDna,
    7,
  );
  assert.ok(
    kegs.boxes.some((b) => b.id.includes(':barrel_hi:')),
    'barrel_rack should stack upper keg',
  );
  assert.ok(
    kegs.boxes.some((b) => b.id.includes(':bottle_a:')),
    'barrel_rack should include bottle shelf',
  );

  const ir = {
    room_id: 'r',
    units_per_block: 16 as const,
    boxes: [...shell.boxes, ...kegs.boxes],
    clear_path_cells: [],
    corbel_blocked_cells: [],
  };
  const ao = bakeSubVoxelContactAo(ir, 0.45);
  const warm = bakeSubVoxelWarmLight(ir);
  assert.equal(ao.size, ir.boxes.length);
  assert.ok(warm.size >= 0);
};

const testShowcaseMastercraftFloor = (): void => {
  const root = path.resolve(__dirname, '../../../..');
  const units = loadAshfoxDir(path.join(root, 'packages/library/std'), 'std');
  for (const [k, v] of loadAshfoxDir(path.join(root, 'docs/showcase/assets'), 'assets'))
    units.set(k, v);
  const files = showcaseEntryNames('structures').map((name) => name + '.ashfox');
  let [sum, scored] = [0, 0];
  for (const f of files) {
    const prod = compileStructureUnits(
      testStructureCatalog,
      `assets/structures/${f}`,
      units,
      {},
      rel,
    );
    const failed = prod.audit.hardGates.filter((g) => !g.passed);
    assert.equal(failed.length, 0, `${f} failed hard gates: ${failed.map((g) => g.id).join(', ')}`);
    // The `tree` audit profile has no interior pillar (building-only checks are skipped).
    if (prod.grid.auditProfile === 'tree') continue;
    const intPillar = prod.audit.pillars.find((p) => p.id === 'interior')!;
    assert.ok(intPillar.score >= 22.5, `${f} interior score ${intPillar.score} < 22.5`);
    for (const r of prod.grid.interiors ?? []) {
      assert.equal(
        r.audit.metrics.activity_completeness_ratio,
        1,
        `${f}:${r.room_id} activity < 100%`,
      );
    }
    [sum, scored] = [sum + intPillar.score, scored + 1];
  }
  const mean = sum / scored;
  assert.ok(mean >= 24.2, `showcase mean interior score ${mean.toFixed(2)} < 24.2`);
};

const FORGE_PROFILE_CASES: readonly {
  readonly kind: string;
  readonly room_id: string;
  readonly room_palette?: InteriorRoomInput['room_palette'];
  readonly expectedRole: ReturnType<typeof resolveRoomProfile>['finishRole'];
  readonly expectedForge: boolean;
  readonly expectToolRack: boolean;
}[] = [
  {
    kind: 'hall',
    room_id: 'bronze_foundry',
    expectedRole: 'smithy',
    expectedForge: true,
    expectToolRack: true,
  },
  {
    kind: 'living',
    room_id: 'pottery_kiln',
    expectedRole: 'smithy',
    expectedForge: true,
    expectToolRack: true,
  },
  {
    kind: 'forge',
    room_id: 'main_hall',
    expectedRole: 'smithy',
    expectedForge: true,
    expectToolRack: true,
  },
  {
    kind: 'workshop',
    room_id: 'smithy',
    expectedRole: 'smithy',
    expectedForge: true,
    expectToolRack: true,
  },
  {
    kind: 'workshop',
    room_id: 'craft_workshop',
    expectedRole: 'hall',
    expectedForge: false,
    expectToolRack: false,
  },
  {
    kind: 'workshop',
    room_id: 'threshing_floor',
    expectedRole: 'barn',
    expectedForge: false,
    expectToolRack: true,
  },
  {
    kind: 'forge',
    room_id: 'camp_forge',
    expectedRole: 'tent',
    expectedForge: false,
    expectToolRack: false,
  },
  {
    kind: 'forge',
    room_id: 'barn_forge',
    expectedRole: 'barn',
    expectedForge: false,
    expectToolRack: true,
  },
  {
    kind: 'kitchen',
    room_id: 'smithy_kitchen',
    expectedRole: 'smithy',
    expectedForge: true,
    expectToolRack: true,
  },
  {
    kind: 'barracks',
    room_id: 'barracks_smithy',
    room_palette: { wall: 'white_wool' },
    expectedRole: 'tent',
    expectedForge: false,
    expectToolRack: false,
  },
];

const testResolvedForgeProfileAndPrecedence = (): void => {
  const fireplaceAlcove: InteriorRoomInput['volumes'] = [
    {
      kind: 'alcove',
      id: 'forge_1',
      alcove_kind: 'fireplace',
      wall: 'north',
      at_u: 2,
      width_b: 3,
      height_b: 3,
    },
  ];
  for (const tc of FORGE_PROFILE_CASES) {
    const room: InteriorRoomInput = {
      ...makeMastercraftRoom(tc.kind, 'rustic', fireplaceAlcove),
      room_id: tc.room_id,
      ...(tc.room_palette ? { room_palette: tc.room_palette } : {}),
    };
    const profile = resolveRoomProfile(room);
    assert.equal(profile.finishRole, tc.expectedRole, `${tc.kind}/${tc.room_id} finishRole`);
    assert.equal(profile.forgeDetail, tc.expectedForge, `${tc.kind}/${tc.room_id} forgeDetail`);
    const vols = buildSculptedVolumes(room, new Map([['forge_1', false]]));
    const volIds = new Set(vols.boxes.map((b) => b.id));
    assert.equal(
      volIds.has('alc_forge_1_blw_l'),
      tc.expectedForge,
      `${tc.kind}/${tc.room_id} bellows`,
    );
    assert.equal(
      volIds.has('alc_forge_1_coal_heap'),
      tc.expectedForge,
      `${tc.kind}/${tc.room_id} coal`,
    );
    const decor = buildInteriorWallDecor(room, testStructure(room, []), room.props ?? []);
    assert.equal(
      decor.some((b) => b.id.startsWith('wtr_')),
      tc.expectToolRack,
      `${tc.kind}/${tc.room_id} tool rack`,
    );
  }
};

testSculptedHearthsAndAltars();
testResolvedForgeProfileAndPrecedence();
testArchitecturalMillworkAndProps();
testShowcaseMastercraftFloor();
console.log('ashfox interior mastercraft regression tests ok');
