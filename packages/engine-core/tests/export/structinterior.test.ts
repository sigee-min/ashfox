import assert from 'node:assert/strict';
import {
  StructureInputError,
  buildStructureGlbBytes,
  compileStructureUnits,
  parseStructureSource,
  parseWorldSource,
} from '../../src';
import type { WorldStructureRef } from '../../src/compiler/world/contract';
import { buildStructureBakedMesh } from '../../src/compiler/structure/mesh/greedyMesh';
import { collectInteriorLights } from '../../src/compiler/structure/meta/playable';
import { assertValidGlb, parseGlb, parseGlbJson, readAccessor } from '../support/glb';
import { meshVertCount, testShowcaseInteriorsInGlb } from '../support/interiorglb';
import { compileDirectoryWorkspace } from '../support/camera';
import { compileWithStdLook, testStructureCatalog } from '../support/look';
import { registerTest } from '../support/pending';
import { compileTestModels } from '../support/propbundle';
import {
  loadShowcaseWorkspaceCached,
  loadStdLibsCached,
  showcaseEntryNames,
} from '../support/showcasecache';
import { shelter, testWorldTrees, VILLAGE_TREE_IMPORTS, worldStructures } from '../support/world';

const testOrthogonalShellAndLosslessInteriorSplit = async (): Promise<void> => {
  const models = compileTestModels(['village_wall', 'wall_lantern']);
  const uniqueModel = models.get('village_wall');
  const repeatModel = models.get('wall_lantern');
  assert.ok(uniqueModel?.kind === 'model' && repeatModel?.kind === 'model');

  const src = `ashfox 1
structure cozy_hall {
  size = (9b, 6b, 9b);
  palette {
    wall = stone_bricks; floor = oak_planks;
    door = iron_door(facing = south, half = lower, hinge = left, open = false);
    bed = red_bed(facing = north, part = foot); torch = torch;
  }
  box { from = (0b, 0b, 0b); to = (8b, 0b, 8b); block = floor; }
  box { from = (0b, 1b, 0b); to = (8b, 4b, 0b); block = wall; }
  box { from = (0b, 1b, 8b); to = (8b, 4b, 8b); block = wall; }
  box { from = (0b, 1b, 1b); to = (0b, 4b, 7b); block = wall; }
  box { from = (8b, 1b, 1b); to = (8b, 4b, 7b); block = wall; }
  box { from = (0b, 5b, 0b); to = (8b, 5b, 8b); block = wall; }
  set { at = (4b, 1b, 8b); block = door; }
  set { at = (2b, 1b, 2b); block = bed; }
  set { at = (4b, 2b, 1b); block = torch; }
}`;
  const base = compileStructureUnits(
    testStructureCatalog,
    'cozy_hall.ashfox',
    new Map([['cozy_hall.ashfox', parseStructureSource(src, 'cozy_hall.ashfox')]]),
    {},
    (_o, spec) => spec,
  );
  const withProps: typeof base = {
    ...base,
    customModels: { main_chest: uniqueModel.model, lamp: repeatModel.model },
    bakedMesh: {
      ...base.bakedMesh,
      instances: [
        { assetKey: 'main_chest', translation: [0, 1, 0], rotation: 0 },
        { assetKey: 'lamp', translation: [-2, 2, -2], rotation: 0 },
        { assetKey: 'lamp', translation: [2, 2, -2], rotation: 180 },
      ],
    },
  };
  const glbBase = buildStructureGlbBytes(base);
  const glbProps = buildStructureGlbBytes(withProps);
  const docBase = parseGlbJson(glbBase);
  const docProps = parseGlbJson(glbProps);
  assert.equal(
    meshVertCount(docProps, docProps.nodes.find((n) => n.name === 'cozy_hall_mesh')!.mesh),
    meshVertCount(docBase, docBase.nodes.find((n) => n.name === 'cozy_hall_mesh')!.mesh),
  );
  const intGroup = docProps.nodes.find((n) => n.name === 'cozy_hall_interior_props')!;
  assert.equal(intGroup.extras?.ashfoxRole, 'interior_props');
  assert.equal(intGroup.extras?.castShadowInWorld, false);
  const intChildren = (intGroup.children ?? []).map((idx) => docProps.nodes[idx]!);
  assert.ok(intChildren.some((c) => c.extensions?.EXT_mesh_gpu_instancing !== undefined));
  await assertValidGlb(glbProps, 'cozy_hall', { allowWarnings: false });
};

const testInfillCatalogKeyAndBasements = (): void => {
  const unit = parseWorldSource(
    `ashfox 1
world alias_hamlet {
${VILLAGE_TREE_IMPORTS}
  import "../structures/thatch_cottage.ashfox" as cottage_alias;
  terrain { size = 128u; chunk_size = 64u; seed = 5; hydrology { rivers = 0; lakes = false; } }
  region vale { landform = continent; at = (0, 0); radius = 120; elevation = 12; climate = temperate; blend = 10; }
  settlement hamlet { at = (0, 0); radius = 30; safe_zone = 32; tier = hamlet; flatten { falloff_radius = 6; elevation = 12; } buildings { cottage_alias as first; } }
}`,
    'alias_hamlet.ashfox',
  );
  const catalog = worldStructures(unit, {
    'structures/thatch_cottage.ashfox': shelter('thatch_cottage', 6, 6, 6, 'dwelling'),
  });
  const ref: WorldStructureRef = {
    ...catalog.get('cottage_alias')!,
    subterraneanVolumes: [{ id: 'cellar_0', min: [-2, -4, -2], max: [2, 0, 2] }],
    subterraneanSockets: [{ id: 'cellar_door', position: [0, -3, 2], normal: [0, 0, 1] }],
  };
  const { settlements, structures } = compileWithStdLook(unit, {
    trees: testWorldTrees(unit),
    structures: new Map([['cottage_alias', ref]]),
    file: 'alias_hamlet.ashfox',
  });
  const infill = settlements[0]!.placements.filter((p) => p.alias.startsWith('lot_'));
  assert.ok(infill.length > 0);
  for (const p of infill) {
    assert.equal(p.structure, ref.id);
    assert.ok(structures?.[p.structure]);
    assert.equal(p.subterraneanVolumes?.[0]?.minY, p.padElevation - 4);
  }
};

const DRAPERY_CHOICES = ['windows', 'doors', 'ceiling_span', 'wall', 'shelf'] as const;
const FACING_CHOICES = ['north', 'south', 'east', 'west'] as const;

const ATELIER = `ashfox 1 module atelier {
  export design boards : interior_profile { layer = floor_pattern; parts = [{u = (1, 15); y = (0, 1); v = (1, 15); tile = primary;}]; }
  export design sliding_shoji : interior_profile { layer = partition; parts = [{u_at = (0, 1); y_at = (0, 1); v = (0, 2); tile = timber;}]; }
  export design ledge : interior_profile { layer = wainscot; parts = [{u = (0, 16); y = (0, 2); v = (0, 6); tile = primary;}]; }
  export design noren : interior_profile { layer = drapery; form = slits; }
  export design tapestry : interior_profile { layer = drapery; form = panel; }
  export design trailing_vine : interior_profile { layer = drapery; form = strands; surface = foliage; }
  ${/export design NordicInterior[^]*?\n {2}\}/
    .exec(loadStdLibsCached().get('std/structure/style/interiors')!)![0]
    .replace('NordicInterior', 'Atelier')
    .replace('architecture = nordic;', 'architecture = atelier; block_palette = nordic;')
    .replace('floor_pattern = plank;', 'floor_pattern = boards;')}
}`;

const entries = [{ name: 'target_room', path: 'target_room.ashfox' }];
const modules = [{ subpath: './atelier', path: 'atelier.ashfox' }];
const manifest = { format: 'ashfox-package', version: 1, dependencies: [], entries, modules };
const userWorkspace = JSON.stringify({
  ...JSON.parse(loadShowcaseWorkspaceCached().cfg),
  packs: [],
  exports: [],
  packages: [{ name: 'rooms', root: 'assets/structures', manifest }],
});

const RACK = 'std/asset/furniture/barrel_rack';
const stoveStd = new Map(loadStdLibsCached()).set(
  RACK,
  loadStdLibsCached().get(RACK)!.replace('contact = wood; }', 'contact = wood; exhaust = true; }'),
);

const compileFiles = (source: string) => {
  const files = [
    { path: 'assets/structures/target_room.ashfox', source },
    { path: 'assets/structures/atelier.ashfox', source: ATELIER },
  ];
  return compileDirectoryWorkspace(userWorkspace, files, stoveStd);
};

const compileUser = (source: string) => {
  const result = compileFiles(source);
  assert.ok(result.ok, JSON.stringify(result.ok ? [] : result.diagnostics));
  const product = result.products.find((p) => p.kind === 'structure');
  assert.ok(product?.kind === 'structure');
  return product.structure;
};

const interiorSource = (item: string, ops = ''): string => `ashfox 1
structure target_room {
  import "./atelier.ashfox" as atelier;
  ${item.includes('stove') ? `import "${RACK}" as stove;` : ''}
  style = atelier.Atelier;
  size = (9b, 12b, 9b);
  palette {
    wall = stone_bricks;
    floor = oak_planks;
    glass = glass_pane;
    door = oak_door(facing = south, half = lower, hinge = left, open = false);
  }
  floor ground {
    at = 0b; height = 5b;
    room hall {
      from = (1b, 1b); size = (7b, 7b); kind = living;
      wall = wall; floor = floor; ceiling = wall;
      interior {
        dna { arch = rustic; }
        ${item}
      }
    }
    facade hall.east { window { at = center; size = (2b, 2b); y_offset = 1b; glass = glass; } }
    facade hall.south { door { at = center; size = (1b, 2b); block = door; } }
  }
  ${ops}
}`;

const compileInterior = (src: string) =>
  compileStructureUnits(
    testStructureCatalog,
    'target_room.ashfox',
    new Map([['target_room.ashfox', parseStructureSource(src, 'target_room.ashfox')]]),
    {},
    (_o, spec) => spec,
  );

const assertRejectedTarget = (
  item: string,
  offending: string,
  choices: readonly string[],
): void => {
  const src = interiorSource(item);
  for (const run of [
    () => parseStructureSource(src, 'target_room.ashfox'),
    () => compileInterior(src),
  ]) {
    assert.throws(run, (err: unknown) => {
      assert.ok(err instanceof StructureInputError, `expected StructureInputError for ${item}`);
      const issue = err.diagnostics[0];
      assert.ok(issue?.location?.span, `expected source span for ${item}`);
      const { start, end } = issue.location.span;
      assert.equal(src.slice(start.offset, end.offset), offending);
      assert.ok(
        err.message.includes(offending),
        `message should name ${offending}: ${err.message}`,
      );
      for (const choice of choices) {
        assert.ok(err.message.includes(choice), `message should list ${choice}: ${err.message}`);
      }
      return true;
    });
  }
};

const testInteriorTargetValidation = (): void => {
  const invalidCases: readonly (readonly [string, string, readonly string[]])[] = [
    ['drapery curtains { on = window; }', 'window', DRAPERY_CHOICES],
    ['drapery noren { on = door; }', 'door', DRAPERY_CHOICES],
    ['drapery banner { on = bogus; }', 'bogus', DRAPERY_CHOICES],
    ['drapery curtains { on = 99; }', '99', DRAPERY_CHOICES],
    [
      'partition screen { style = sliding_shoji; on = diagonal; at = 5; }',
      'diagonal',
      FACING_CHOICES,
    ],
    ['partition screen { style = sliding_shoji; on = 99; at = 5; }', '99', FACING_CHOICES],
    [
      'partition screen { style = sliding_shoji; on = diagonal; axis = x; at = 5; }',
      'diagonal',
      FACING_CHOICES,
    ],
    ['partition screen { style = sliding_shoji; axis = y; at = 5; }', 'y', ['x', 'z']],
    [
      'partition screen { style = sliding_shoji; on = east; axis = x; at = 5; }',
      'x',
      ['east', 'z'],
    ],
  ];
  for (const [item, offending, choices] of invalidCases) {
    assertRejectedTarget(item, offending, choices);
  }

  const draperyCases: readonly (readonly [string, string, 'window' | 'door' | 'span'])[] = [
    ['drapery curtains { on = windows; }', 'windows', 'window'],
    ['drapery curtains { }', 'windows', 'window'],
    ['drapery noren { on = doors; }', 'doors', 'door'],
    ['drapery banner { on = ceiling_span; }', 'ceiling_span', 'span'],
    ['drapery tapestry { on = wall; }', 'wall', 'span'],
    ['drapery trailing_vine { on = shelf; }', 'shelf', 'span'],
    [
      'drapery curtains { on = windows; from = (32, 64, 32); to = (64, 48, 32); }',
      'windows',
      'span',
    ],
  ];
  for (const [item, expectedTarget, mode] of draperyCases) {
    const product = compileUser(interiorSource(item));
    const room = product.grid.interiors?.[0];
    assert.ok(room, `expected compiled interior for ${item}`);
    const draped = room.input.draperies?.[0];
    assert.ok(draped, `expected lowered drapery for ${item}`);
    assert.equal(draped.on_target, expectedTarget);
    if (mode === 'window') assert.equal(draped.facing, 'east');
    else if (mode === 'door') assert.equal(draped.facing, 'south');
    assert.ok(
      room.ir.boxes.some((b) => b.semantic_tag?.startsWith('drapery:')),
      `expected emitted drapery boxes for ${item}`,
    );
  }

  const partitionCases: readonly (readonly [string, 'x' | 'z'])[] = [
    ['partition screen { style = sliding_shoji; at = 5; }', 'x'],
    ['partition screen { style = sliding_shoji; on = east; at = 5; }', 'z'],
    ['partition screen { style = sliding_shoji; on = north; at = 5; }', 'x'],
    ['partition screen { style = sliding_shoji; axis = x; at = 5; }', 'x'],
    ['partition screen { style = sliding_shoji; axis = z; at = 5; }', 'z'],
    ['partition screen { style = sliding_shoji; on = east; axis = z; at = 5; }', 'z'],
  ];
  for (const [item, expectedAxis] of partitionCases) {
    const product = compileUser(interiorSource(item));
    const room = product.grid.interiors?.[0];
    const part = room?.input.volumes.find((v) => v.kind === 'partition');
    assert.ok(part && part.kind === 'partition', `expected partition volume for ${item}`);
    assert.equal(part.axis, expectedAxis, item);
  }
  const named = interiorSource('architecture { floor_pattern = atelier.boards; }');
  const own = compileUser(named.replace('style = atelier.Atelier;', ''));
  assert.ok(own.grid.interiors![0]!.ir.boxes.some((b) => b.semantic_tag === 'floor_boards'));
  const spare = compileFiles(named.replace('as atelier;', `as atelier; import "${RACK}" as x;`));
  assert.equal(spare.ok ? '' : spare.diagnostics[0]!.code, 'structure.unused-import');
};

const UPPER = `floor upper { at = 5b; height = 4b; room loft { from = (1b, 1b); size = (7b, 7b);
    wall = wall; floor = floor; ceiling = floor; interior { dna { arch = rustic; } } } }
  staircase { in_room = hall; style = spiral; at = (4b, 4b); y_from = 0b; y_to = 5b;
    facing = south; width = 1b; stair = oak_stairs; landing = floor; headroom = 3b; }`;
const FLUE = `roof { on = hall; style = gable; axis = x; stair = wall; trim = wall; ridge = wall;
  gable = wall; chimney { room = hall; corner = nw; offset = (2b, 1b); width = 1b; rise = 2b;
  block = wall; cap = true; } }`;
const column = 'box { from = (0b, 0b, 0b); to = (0b, 8b, 0b); block = wall; }';
const arm = (block: string) => `box { from = (1b, 8b, 0b); to = (7b, 8b, 0b); block = ${block}; }`;
const FLOATING = 'set { at = (0b, 9b, 0b); block = wall; }';
const TIP = 'set { at = (7b, 8b, 0b); block = wall; }';
const INTRUSION = 'set { at = (2b, 2b, 4b); block = wall; }';
const BLOCKER = 'set { at = (5b, 4b, 5b); block = wall; }';
const STOVE = 'place stove { asset = stove; at = (3, 1, 2); }';

/** Interior item, added operations, the fault they raise and the operation it blames. */
const LOADS: readonly (readonly [string, string, string?, string?])[] = [
  ['architecture { wainscot = ledge; }', '', 'structure.invalid-profile'],
  ['architecture { wainscot = atelier.paneled; }', '', 'structure.invalid-profile'],
  ['architecture { wainscot = absent.paneled; }', '', 'structure.invalid-profile'],
  ['', `${column} ${arm('floor')}`],
  ['', `${column} ${arm('wall')}`, 'structure.unsupported', arm('wall')],
  ['', `${column} ${arm('floor')} ${TIP}`, 'structure.unsupported', TIP],
  ['', `${column} mirror { axis = z; at = 4; ${FLOATING} }`, 'structure.unsupported', FLOATING],
  ['', INTRUSION, 'structure.wall-intrusion', INTRUSION],
  ['', `${UPPER} ${BLOCKER}`, 'structure.stair-blocked', BLOCKER],
  ['place shelf { asset = stove; at = (4, 3, 4); }', '', 'structure.interior-prop-collision'],
  [STOVE, FLUE],
  [STOVE, '', 'structure.blocked-exhaust'],
  [STOVE, `${FLUE} carve { from = (4b, 4b, 3b); to = (4b, 4b, 3b); }`, 'structure.blocked-exhaust'],
];

const GLAZED = `mirror { axis = z; at = 4; facade hall.north {
  window { at = 1; size = (1b, 2b); y_offset = 1b; glass = glass; } } }`;
const SIDE = `room side { from = (4b, 1b); size = (4b, 7b); kind = living; wall = wall;
  floor = floor; ceiling = wall; } facade hall.east`;

const testLoadsAndRecords = (): void => {
  for (const [item, ops, code, blamed] of LOADS) {
    const source = interiorSource(item, ops);
    const result = compileFiles(source);
    const issue = result.ok ? undefined : result.diagnostics[0]!;
    assert.equal(issue?.code, code, `${ops}: ${issue?.message}`);
    const span = issue?.location?.span;
    if (blamed) assert.equal(source.slice(span!.start.offset, span!.end.offset), blamed);
    if (code) continue;
    const moved = `// moved\n\n${source}`;
    assert.deepEqual(
      buildStructureGlbBytes(compileUser(moved)),
      buildStructureGlbBytes(compileUser(source)),
    );
  }
  const [hall, loft] = compileUser(interiorSource('', UPPER)).grid.roomRecords!;
  assert.deepEqual([hall!.ceiling.owner, ...hall!.adjacent, ...loft!.adjacent], [loft!.id]);
  const [fired] = compileUser(interiorSource(STOVE, FLUE)).grid.roomRecords!;
  assert.equal(fired!.supports[0]!.on, 'floor');
  const glazed = compileUser(interiorSource('', GLAZED)).grid.roomRecords![0]!;
  const seen = glazed.openings.map((o) => `${o.outward}:${o.clearArea}`).sort();
  assert.deepEqual(seen, ['0,0,-1:512', '0,0,1:512', '0,0,1:512', '1,0,0:1024']);
  const split = interiorSource('').replace('size = (7b, 7b)', 'size = (4b, 7b)');
  const [left, right] = compileUser(split.replace('facade hall.east', SIDE)).grid.roomRecords!;
  assert.deepEqual(
    [left!.adjacent, right!.openings.map((o) => [o.outward, o.beyond])],
    [[right!.id], [[[-1, 0, 0], 'target_room/ground/hall']]],
  );
};

const testOpenTrussFramingAndMountLighting = (): void => {
  const product = compileInterior(
    `ashfox 1\nstructure truss_probe { size = (11b, 8b, 9b); palette { wall = stone_bricks; floor = oak_planks; door = oak_door(facing = south, half = lower, hinge = left, open = false); } floor ground { at = 0b; height = 7b; room hall { from = (1b, 1b); size = (9b, 7b); kind = hall; wall = wall; floor = floor; ceiling = floor; interior { dna { arch = rustic; } architecture { ceiling = open_truss; } } } facade hall.south { door { at = center; size = (1b, 2b); block = door; } } } }`,
  );
  const room = product.grid.interiors![0]!;
  assert.ok(room.ir.boxes.some((b) => b.fixture === 'truss'));
  const colorSum = (irBoxes: typeof room.ir.boxes, default_on: boolean) => {
    const lightPos = [4.5, 2.875, 3.5] as const;
    const props = { default_on, emission: 'lantern', intensity: 40, radius: 12, color: '#ff9d3b' };
    const anchor = {
      id: 'hall:l:glow',
      schema: 'std.toggle_light',
      position: lightPos,
      normal: [0, 1, 0] as const,
      rotation: [0, 0, 0] as const,
      space: '3d' as const,
      room: 'hall',
      parent: { kind: 'room' as const, id: 'hall' },
      props,
    };
    const grid = {
      ...product.grid,
      interiors: [{ ...room, ir: { ...room.ir, boxes: irBoxes }, anchors: [anchor] }],
    };
    const bakedMesh = buildStructureBakedMesh(
      { id: 'truss_probe', ...testStructureCatalog },
      grid,
      product.lighting,
      product.customModels,
      { blockSettings: product.blockSettings },
    );
    const parsed = parseGlb(buildStructureGlbBytes({ ...product, grid, bakedMesh }));
    const mesh = parsed.doc.meshes.find((_, i) =>
      parsed.doc.nodes.some((n) => n.name === 'truss_probe_interior_mesh' && n.mesh === i),
    )!;
    const prim =
      mesh.primitives.find((p) => {
        const y = readAccessor(parsed.doc, parsed.bin, p.attributes.POSITION!);
        return Math.abs(y[1]! - 2.25) < 0.01 || Math.abs(y[4]! - 2.25) < 0.01;
      }) ?? mesh.primitives[0]!;
    const pos = readAccessor(parsed.doc, parsed.bin, prim.attributes.POSITION!);
    const cols = readAccessor(parsed.doc, parsed.bin, prim.attributes.COLOR_0!);
    let sum = 0;
    for (let i = 0; i < cols.length / 3; i += 1) if (pos[i * 3 + 2]! > 0.2) sum += cols[i * 3]!;
    return sum;
  };
  const bx = (
    id: string,
    f: [number, number, number],
    t: [number, number, number],
    tile: string,
    ls = false,
  ) => ({
    id,
    from_16: f,
    to_16: t,
    tile_id: tile,
    layer: (ls ? 'emissive' : 'opaque') as 'opaque' | 'emissive',
    collides: !ls,
    contactShade: !ls,
    lightSource: ls,
  });
  const slab = bx('rx', [48, 32, 48], [96, 36, 96], 'oak_planks');
  const wall = bx('oc', [48, 32, 68], [96, 64, 72], 'stone_bricks');
  const glow = bx('bx', [70, 44, 54], [74, 48, 58], 'window_glow', true);
  const [litOn, litOff] = [colorSum([slab], true), colorSum([slab], false)];
  const [litDedup, litOcc] = [colorSum([slab, glow], true), colorSum([slab, wall], true)];
  assert.ok(litOn > litOff + 0.25, `mount on (${litOn}) > off (${litOff})`);
  assert.ok(Math.abs(litDedup - litOn) < 0.01, `dedup (${litDedup} vs ${litOn})`);
  assert.ok(litOcc < litOn, `occluded (${litOcc} vs ${litOn})`);
  const mkHook = (id: string, default_on: boolean, intensity: number) => ({
    kind: 'toggle_light' as const,
    id,
    light_id: `r:${id}`,
    position: [1, 2, 1] as const,
    color: '#ffd080',
    default_on,
    emission: { intensity },
  });
  const [onHook, offHook] = [mkHook('a', true, 25), mkHook('b', false, 45)];
  const collect = (hooks: readonly (typeof onHook)[], light?: { level: number; warmth: number }) =>
    collectInteriorLights(
      {
        ...product.grid,
        interiors: [
          {
            ...room,
            input: {
              ...room.input,
              bounds_from: [0, 0, 0] as const,
              bounds_to: [3, 4, 3] as const,
              ...(light ? { program: { ...room.input.program!, light } } : {}),
            },
            playable_meta: { ...room.playable_meta, hooks },
          },
        ],
      },
      [],
    );
  for (const [label, hooks, light, expected] of [
    ['on-only', [onHook], undefined, [['r:a', 15.75]]],
    ['on+off', [onHook, offHook], undefined, [['r:a', 15.75]]],
    ['all-off', [offHook], undefined, []],
    ['target on+off', [onHook, offHook], { level: 20, warmth: 0 }, [['r:a', 20]]],
  ] as const) {
    assert.deepEqual(
      collect(hooks, light).map((l) => [l.id, l.intensity]),
      expected,
      label,
    );
  }
};

registerTest(
  (async () => {
    testInteriorTargetValidation();
    testOpenTrussFramingAndMountLighting();
    testLoadsAndRecords();
    await testOrthogonalShellAndLosslessInteriorSplit();
    await testShowcaseInteriorsInGlb(showcaseEntryNames('structures'));
    testInfillCatalogKeyAndBasements();
    console.log('structure lossless interior split tests ok');
  })(),
);
