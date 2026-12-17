import { testStructureCatalog, testSurfaceCatalog } from '../support/look';
import { cell } from '../support/blocks';
import { compileDirectoryWorkspace } from '../support/camera';
import { loadStdLibsCached } from '../support/stdlibs';
import { buildStructureGlbBytes } from '../../src';
import {
  resolveRoomTrimProfile,
  resolveStructureTrimProfile,
} from '../../src/compiler/structure/trim/roomTrim';
import { buildStandaloneWorkspace } from '../../src/project/directory/slice';
import { assertPaneSlots, assertPaneIntervals, assertChimneyMasks } from '../support/trimdetails';
import {
  baseProbe,
  bareGrid,
  trimProbe,
  fixture,
  assertHeaderContacts,
  assertCorbels,
  assertTrimRuns,
  assertCustomTrim,
  assertOpeningIndex,
} from '../support/trimprobe';
import assert from 'node:assert/strict';
import {
  BatchStore,
  type MeshCtx,
  type NonFullScratch,
} from '../../src/compiler/structure/mesh/batch';
import { cacheBlockState } from '../../src/compiler/structure/mesh/faceTexture';
import { describeBlockState } from '../../src/compiler/structure/tiles/blocks';
import { isKnownTile } from '../../src/compiler/structure/tiles/tileSemantics';
import { isInteriorRoomAirCell } from '../../src/compiler/structure/interior/roomMask';
import {
  isInsideEnclosedRoom,
  isNearEnclosedRoom,
} from '../../src/compiler/structure/weather/vertexWeather';
import { emitPlinthCourses } from '../../src/compiler/structure/trim/trimPlinth';
import { emitArchitecturalTrims, emitTrimBoxes } from '../../src/compiler/structure/trim/trim';
import { resolveTrimProfile } from '../../src/compiler/structure/trim/trimProfile';
import { compileOne, makeBuildingSource, validateGlb } from '../support/trimfixture';
import { assertCrownCandidates, trimFixture, type Grid } from '../support/crown';
import { publishReadonly } from '../../src/readonlyBuffer';
import { emitGableTrussFraming } from '../../src/compiler/structure/trim/trimGableTruss';
import type { GableTriangle } from '../../src/compiler/structure/trim/gableChains';
import { GableOpenings } from '../../src/compiler/structure/trim/gableOpenings';
import { emitGableWindows } from '../../src/compiler/structure/trim/trimGable';
import { indexTrimCandidates } from '../../src/compiler/structure/trim/trimCandidates';
import { ALL_ARCHES, collectSlotTiles } from '../support/trimfixture';

function wallFixture(base: Grid, height: number) {
  const grid: Grid = {
    ...base,
    size: [63, height, 1],
    customTags: Array(63 * height).fill(null),
    states: ['minecraft:air', 'minecraft:oak_planks'].map(cell),
    voxels: publishReadonly(new Int32Array(63 * height).fill(1)),
    rooms: [],
    interiors: [],
    openings: [],
  };
  const rows = Array.from({ length: height }, (_, y) => ({ y, u0: 0, u1: 62 }));
  const g: GableTriangle = {
    dir: 'north',
    ax: true,
    v: 0,
    yBase: 0,
    yApex: height - 1,
    uBase0: 0,
    uBase1: 62,
    rows,
    masonryWall: false,
  };
  return { grid, g };
}

function assertStrutSpans(base: Grid) {
  const { grid, g } = wallFixture(base, 2);
  for (const pane of [-1, 3, 59]) {
    const samples: number[] = [];
    const t = trimFixture(grid, () => 1);
    const openings = new GableOpenings(g);
    if (pane >= 0) openings.addFeature(pane, 0, false);
    emitGableTrussFraming(
      { ...t, emitStrut: (_, __, [x]) => samples.push(x) },
      g,
      t.profile,
      openings,
    );
    assert.deepEqual(
      samples.filter((x) => x > 10 && x < 52),
      pane < 0 ? [16, 46] : pane === 3 ? [46] : [16],
    );
  }
}

function assertSeparateGables(base: Grid) {
  const cells = new Int32Array(15 * 4);
  for (const y of [1, 2]) {
    for (const start of [0, 8]) cells.set([2, 1, 1, 1, 1, 1, 2], 15 * y + start);
  }
  for (const x of [3, 11]) {
    const grid: Grid = {
      ...base,
      size: [15, 4, 1],
      rooms: [],
      interiors: [],
      states: ['minecraft:air', 'minecraft:oak_planks', 'minecraft:oak_stairs'].map(cell),
      voxels: publishReadonly(cells.slice()),
      openings: [{ room: 'hall', kind: 'window', wall: 'north', from: [x, 1, 0], to: [x, 1, 0] }],
    };
    const vents: number[] = [],
      jambs: number[] = [];
    const t = trimFixture(grid, ([u], _, spec, tile) => {
      if (tile === 'iron_flue') vents.push(u);
      if (spec.from[2] === -1.5 && spec.to[1] === 16) jambs.push(u);
      return 1;
    });
    const slopes = indexTrimCandidates(t.ctx).slopes;
    emitGableWindows(t, new Map([['north', slopes.get('north')!]]));
    assert.deepEqual(vents, [14 - x]);
    assert.deepEqual(jambs, [x - 1, x + 1]);
  }
}
function assertJambLimits(base: Grid) {
  for (const height of [32, 128]) {
    const { grid, g } = wallFixture(base, height);
    for (const end of [height - 2, height + 10]) {
      let reads = 0;
      const rows = new Proxy(g.rows, {
        get(target, key) {
          reads++;
          return Reflect.get(target, key);
        },
      });
      const jambs: number[] = [],
        lintels: number[] = [];
      const t = trimFixture(grid, ([x, y], _, spec) => {
        if (spec.from[2] === -1.5) (x === 3 ? lintels : jambs).push(y);
        return 1;
      });
      const openings = new GableOpenings(g);
      openings.add({ u0: 3, u1: 3, y0: -10, y1: end, authored: true });
      emitGableTrussFraming(t, { ...g, rows }, t.profile, openings);

      assert.deepEqual(
        jambs,
        Array.from({ length: Math.min(height, end + 1) }, (_, i) => [i, i]).flat(),
      );
      assert.deepEqual(lintels, end < height ? [height - 1] : []);
      assert.ok(reads < height * 15);
    }
  }
}
const testAllTwelveCraftSlotProfiles = (): void => {
  for (const arch of ALL_ARCHES) {
    const prof = resolveTrimProfile(testStructureCatalog.trim, arch);
    for (const tile of collectSlotTiles(arch)) {
      assert.ok(isKnownTile(testSurfaceCatalog, tile), `${arch} uses unknown tile "${tile}"`);
    }
    assert.ok(prof.slots.plinth.depth > 0 && prof.slots.plinth.height > 0);
    assert.ok(prof.slots.opening.recessDepth > 0 && prof.slots.opening.sillDepth > 0);
    assert.ok(prof.slots.canopy.projection >= 10 && prof.slots.canopy.projection <= 14);
  }
  assert.equal(
    resolveTrimProfile(testStructureCatalog.trim, 'rustic').slots.plinth.style,
    'stepped_masonry',
  );
  assert.equal(
    resolveTrimProfile(testStructureCatalog.trim, 'modern').slots.plinth.style,
    'shadow_reveal',
  );
  assert.equal(
    resolveTrimProfile(testStructureCatalog.trim, 'scifi').slots.plinth.style,
    'armored_skirt',
  );
  assert.equal(
    resolveTrimProfile(testStructureCatalog.trim, 'modern').slots.opening.windowAccent,
    'brise_soleil',
  );
  assert.equal(
    resolveTrimProfile(testStructureCatalog.trim, 'scifi').slots.opening.windowAccent,
    'diagnostic_trim',
  );
  assert.equal(
    resolveTrimProfile(testStructureCatalog.trim, 'gothic').slots.opening.headerStyle,
    'keystone_arch',
  );
  assert.equal(
    resolveTrimProfile(testStructureCatalog.trim, 'desert').slots.crown.parapetStyle,
    'stepped_coping',
  );
  assert.equal(
    resolveTrimProfile(testStructureCatalog.trim, 'scifi', { accentHex: '#ffaa38' }).slots.details
      .sconceGlowTile,
    'scifi_led_amber',
  );
};

const emittedTrimTileKeys = (product: ReturnType<typeof compileOne>): ReadonlySet<string> => {
  const descriptors = product.grid.states.map(describeBlockState);
  const parsedStates = product.grid.states.map(cacheBlockState);
  const ctx: MeshCtx = {
    grid: product.grid,
    descriptors,
    parsedStates,
    lighting: product.lighting,
    maxY: product.grid.size[1],
    batches: new BatchStore(),
  };
  const scratch: NonFullScratch = {
    from: [0, 0, 0],
    to: [0, 0, 0],
    uvs: new Array(8),
    colors: new Array(12).fill(1),
  };
  emitArchitecturalTrims(ctx, scratch);
  return new Set([...ctx.batches.batches.values()].map((b) => `${b.layer}:${b.tileId}`));
};

const testRusticTrim = async (): Promise<void> => {
  const rustic = compileOne(
    makeBuildingSource('rustic_craft', 'rustic', 'gable', 'white_terracotta', 'oak_log(axis = y)'),
    'rustic_craft.ashfox',
  );
  assert.ok((rustic.bakedMesh.trimCount ?? 0) > 80);
  assertStrutSpans(rustic.grid);
  assertSeparateGables(rustic.grid);
  assertJambLimits(rustic.grid);
  assertCrownCandidates(rustic.grid);
  const rusticTiles = emittedTrimTileKeys(rustic);
  assert.ok(rusticTiles.has('opaque:flower_box'), 'rustic should emit flower_box window accent');
  assert.ok(rusticTiles.has('opaque:cobblestone'), 'rustic should emit cobblestone plinth');
  assert.ok(
    rusticTiles.has('opaque:timber_trim'),
    'rustic should emit timber_trim pilasters/ridge',
  );
  assert.ok(rusticTiles.has('emissive:lantern'), 'rustic door sconces expected');
  await validateGlb(rustic, 'rustic_craft');
};

const testModernTrim = async (): Promise<void> => {
  const modern = compileOne(
    makeBuildingSource('modern_craft', 'modern', 'flat_parapet', 'smooth_quartz', 'gray_concrete'),
    'modern_craft.ashfox',
  );
  assert.ok((modern.bakedMesh.trimCount ?? 0) > 80);
  const modernTiles = emittedTrimTileKeys(modern);
  assert.ok(modernTiles.has('opaque:concrete_coping'));
  assert.ok(modernTiles.has('opaque:anodized_mullion'));
  assert.ok(modernTiles.has('emissive:window_glow'));
  await validateGlb(modern, 'modern_craft');
};

const testScifiTrim = async (): Promise<void> => {
  const scifi = compileOne(
    makeBuildingSource(
      'scifi_craft',
      'scifi',
      'armored_bulkhead',
      'light_gray_concrete',
      'gray_concrete',
    ),
    'scifi_craft.ashfox',
  );
  assert.ok((scifi.bakedMesh.trimCount ?? 0) > 80);
  const scifiTiles = emittedTrimTileKeys(scifi);
  assert.ok(scifiTiles.has('opaque:scifi_rib'));
  assert.ok(scifiTiles.has('emissive:scifi_led_cyan'));
  await validateGlb(scifi, 'scifi_craft');
};

const testDesertTrim = async (): Promise<void> => {
  const desert = compileOne(
    makeBuildingSource('desert_craft', 'desert', 'flat_parapet', 'terracotta', 'smooth_stone'),
    'desert_craft.ashfox',
  );
  assert.ok((desert.bakedMesh.trimCount ?? 0) > 60);
  const desertTiles = emittedTrimTileKeys(desert);
  assert.ok(desertTiles.has('opaque:terracotta'));
  assert.ok(desertTiles.has('opaque:smooth_stone'));
  await validateGlb(desert, 'desert_craft');
};

const testGothicTrim = async (): Promise<void> => {
  const gothic = compileOne(
    makeBuildingSource('gothic_craft', 'gothic', 'gable', 'stone_bricks', 'chiseled_stone_bricks'),
    'gothic_craft.ashfox',
  );
  assert.ok((gothic.bakedMesh.trimCount ?? 0) > 80);
  const gothicTiles = emittedTrimTileKeys(gothic);
  assert.ok(gothicTiles.has('opaque:weathered_stone'));
  assert.ok(gothicTiles.has('opaque:chiseled_stone_bricks'));
  assert.ok(gothicTiles.has('emissive:soul_lantern'));
  await validateGlb(gothic, 'gothic_craft');
};

const testRoomProbes = (): void => {
  for (const count of [4, 8]) {
    const rooms = Array.from(
      { length: count },
      (_, i) =>
        `room r${i} { from = (${1 + 7 * i}b, 1b); size = (5b, 5b); kind = living;
        plinth = stone; wall = stone; floor = stone; ceiling = stone; }`,
    );
    const product = compileOne(`ashfox 1
structure spaced {
  density = 2; seed = 42; size = (${7 * count}b, 7b, 7b);
  palette { stone = stone_bricks; }
  floor ground { at = 0b; height = 4b; ${rooms.join(' ')} }
}`);
    let reads = 0;
    const tracked = product.grid.rooms.map((room) => ({
      ...room,
      get enclosed() {
        reads++;
        return room.enclosed;
      },
    }));
    const grid = { ...product.grid, rooms: tracked };
    const descriptors = grid.states.map(describeBlockState);
    const parsedStates = grid.states.map(cacheBlockState);
    const ctx = { grid, descriptors, parsedStates, maxY: 2 };
    const boxes = emitPlinthCourses(
      {
        ctx,
        profile: resolveTrimProfile(testStructureCatalog.trim, 'medieval'),
        emitBox: () => 1,
        emitStrut: () => 0,
      },
      indexTrimCandidates(ctx).plinth,
    );
    assert.equal(boxes, 12 * count);
    assert.equal(reads, 2 * count);
    const first = tracked[0]!;
    const adjacent = { ...tracked[1]!, from: [5, 0, 1], to: [9, 4, 5] } as const;
    const shared = { ...grid, rooms: [first, adjacent] };
    assert.ok(isInteriorRoomAirCell(shared, 4, 2, 3));
    assert.ok(isInteriorRoomAirCell(shared, 6, 2, 3));
    assert.equal(isInteriorRoomAirCell(shared, 5, 2, 3), false);
    assert.ok(isInsideEnclosedRoom(shared, 5, 2, 3));
    assert.equal(isInteriorRoomAirCell(shared, 3, 0, 3), false);
    assert.equal(isInteriorRoomAirCell(shared, 3, 4, 3), false);
    assert.ok(isNearEnclosedRoom(shared, 0, 2, 3));
    assert.equal(isInsideEnclosedRoom(shared, 0, 2, 3), false);
    assert.equal(isInteriorRoomAirCell(shared, -1, 2, 3), false);
    const open = { ...grid, rooms: [{ ...first, enclosed: false }] };
    assert.equal(isInteriorRoomAirCell(open, 3, 2, 3), false);
  }
};

ALL_ARCHES.forEach(assertHeaderContacts);
assertCorbels();
assertTrimRuns();
assertCustomTrim();
assertOpeningIndex();
assertPaneSlots();
assertPaneIntervals();
assertChimneyMasks();
for (const size of [16, 32, 64]) {
  const { t } = baseProbe(size);
  const faces = indexTrimCandidates(t.ctx).plinth;
  let candidates = 0;
  for (const rows of faces.get(0)!.values())
    for (const offsets of rows.values()) candidates += offsets.length;
  assert.equal(candidates, 4 * size);
  assert.equal(emitPlinthCourses(t, faces), 12);
}

for (const [offset, hole, oct] of [
  [0, false, false],
  [1, false, false],
  [0, true, false],
  [0, false, true],
] as const) {
  const { t, boxes } = baseProbe(5, offset, hole, oct);
  const count = emitPlinthCourses(t, indexTrimCandidates(t.ctx).plinth);
  const { depth: d, height } = t.profile.slots.plinth;
  const spans = boxes
    .filter((b) => b.from[1] === 0 && b.to[1] === height)
    .map(({ p, from, to }) => [p[0] - offset, p[2], from[0], from[2], to[0], to[2]]);
  // Each span includes its anchor and local XZ bounds. Only east/west faces wrap.
  const expected = oct
    ? [
        [1, 0, 0, -d, 48, 0],
        [0, 1, 0, -d, 16, 0],
        [4, 1, 0, -d, 16, 0],
        [1, 4, 0, 16, 48, 16 + d],
        [0, 3, 0, 16, 16, 16 + d],
        [4, 3, 0, 16, 16, 16 + d],
        [0, 1, -d, -d, 0, 48 + d],
        [1, 0, -d, -d, 0, 16],
        [1, 4, -d, 0, 0, 16 + d],
        [4, 1, 16, -d, 16 + d, 48 + d],
        [3, 0, 16, -d, 16 + d, 16],
        [3, 4, 16, 0, 16 + d, 16 + d],
      ]
    : [
        [0, 0, 0, -d, 80, 0],
        [0, 4, 0, 16, 80, 16 + d],
        [0, 0, -d, -d, 0, 80 + d],
        [4, 0, 16, -d, 16 + d, 80 + d],
      ];
  if (hole)
    expected.push(
      [2, 3, 0, -d, 16, 0],
      [2, 1, 0, 16, 16, 16 + d],
      [3, 2, -d, 0, 0, 16],
      [1, 2, 16, 0, 16 + d, 16],
    );
  assert.equal(count, expected.length * 3);
  assert.deepEqual(spans.map(String).sort(), expected.map(String).sort());
}

const main = async (): Promise<void> => {
  testRoomProbes();
  testAllTwelveCraftSlotProfiles();
  await testRusticTrim();
  await testModernTrim();
  await testScifiTrim();
  await testDesertTrim();
  await testGothicTrim();
  console.log('ashfox facade craft slots and trim tests ok');
};

const pending = main().catch((err) => {
  console.error(err);
  process.exit(1);
});
const bucket = (globalThis as { __ashfoxEngineTestPromises?: Promise<unknown>[] })
  .__ashfoxEngineTestPromises;
if (Array.isArray(bucket)) bucket.push(pending);

for (const shape of ['rect', 'octagon'] as const) {
  const grid = bareGrid([9, 4, 9], ['minecraft:stone']);
  for (const x of [1, 7])
    for (const z of [1, 7]) for (let y = 0; y < 4; y++) grid.voxels[y * 81 + z * 9 + x] = 1;
  const { t, boxes } = trimProbe({
    ...grid,
    rooms: [{ ...fixture.rooms[0]!, enclosed: true, shape, from: [1, 0, 1], to: [7, 3, 7] }],
  });
  const profile = resolveTrimProfile(testStructureCatalog.trim, 'desert');
  emitTrimBoxes(t.ctx, t.emitBox, t.emitStrut, profile);
  const pillars = boxes.filter(
    (b) => b.p[1] === 0 && b.tile === profile.slots.frame.primaryTile && b.to[1] - b.from[1] > 32,
  );
  assert.deepEqual(
    [...new Set(pillars.map((b) => b.p.join(',')))].sort(),
    shape === 'rect' ? ['1,0,1', '1,0,7', '7,0,1', '7,0,7'] : [],
  );
}

// Custom workspace trim profile overrides propagate into room trim sections and GLB output.
{
  const path = 'assets/structures/lodge.ashfox';
  const modulePath = 'assets/module/styles.ashfox';
  const config = buildStandaloneWorkspace({
    entries: [{ name: 'lodge', path }],
    filePaths: [path, modulePath],
  });
  const libs = loadStdLibsCached();
  const design = (name: string) => {
    const source = libs.get('std/structure/surface/materials')!;
    const start = source.indexOf('export design ' + name + ' :');
    assert.ok(start >= 0);
    return source.slice(start, source.indexOf('\n  }', start) + 4);
  };
  const style = design('RusticInterior')
    .replace('RusticInterior', 'Harbor')
    .replace('architecture = rustic;', 'architecture = harbor; block_palette = rustic;')
    .replace('trim_profile = rustic;', 'trim_profile = pier;')
    .replace('default_interior = true;', '');
  const section = design('RusticSection')
    .replace('RusticSection', 'Pier')
    .replace('arch = rustic;', 'arch = pier;');
  const source = makeBuildingSource('lodge', 'rustic', 'gable', 'stone', 'oak_log(axis = y)')
    .replace('dna { arch = rustic; }', '')
    .replace(
      'density = 2;',
      'import "../module/styles.ashfox" as styles; style = styles.Harbor; density = 2;',
    );
  const render = (top: number) => {
    const result = compileDirectoryWorkspace(
      config.configJson,
      [
        { path, source },
        {
          path: modulePath,
          source: `ashfox 1 module styles { ${style} ${section.replace('(0.7, 6.2)', `(0.7, ${top})`)} }`,
        },
      ],
      libs,
    );
    assert.ok(result.ok, result.ok ? '' : JSON.stringify(result.diagnostics));
    const product = result.products.find((p) => p.kind === 'structure')!.structure;
    const { grid } = product;
    assert.equal(resolveStructureTrimProfile(grid).arch, 'pier');
    assert.equal(grid.interiors![0]!.input.style_dna.arch, 'harbor');
    const local = resolveRoomTrimProfile(
      grid,
      'hall',
      resolveStructureTrimProfile(grid, { arch: 'rustic' }),
    );
    assert.equal(local.arch, 'pier');
    assert.deepEqual(local.slots.opening.section, [
      [0, 4.2],
      [0.7, top],
    ]);
    return buildStructureGlbBytes(product);
  };
  assert.notDeepEqual(render(5), render(7));
}
