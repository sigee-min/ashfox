import { baseProbe, bareGrid, fixture, trimProbe } from '../support/trimprobe';
import { emitEntryCanopies } from '../../src/compiler/structure/trim/trimCanopy';
import { emitWindowAndDoorTrims } from '../../src/compiler/structure/trim/trimOpenings';
import { exposedBaseRows } from '../../src/compiler/structure/interior/roomMask';
import { CARDINALS } from '../../src/compiler/structure/gridQuery';
import { emitFacadeAccents } from '../../src/compiler/structure/trim/trimAccents';
import { emitTimberBayFraming } from '../../src/compiler/structure/trim/trimFraming';
import { emitTrimBoxes } from '../../src/compiler/structure/trim/trim';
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
import { emitArchitecturalTrims } from '../../src/compiler/structure/trim/trim';
import { resolveTrimProfile } from '../../src/compiler/structure/trim/trimProfile';
import type { TrimArchKind } from '../../src/compiler/structure/trim/trimSlotPresets';
import { compileOne, makeBuildingSource, validateGlb } from '../support/trimfixture';

import { assertCrownCandidates, trimFixture, type Grid } from '../support/crown';
import { publishReadonly } from '../../src/readonlyBuffer';
import {
  emitGableTrussFraming,
  type GableTriangle,
} from '../../src/compiler/structure/trim/trimGableTruss';

function wallFixture(base: Grid, height: number) {
  const grid: Grid = {
    ...base,
    size: [63, height, 1],
    customTags: Array(63 * height).fill(null),
    states: ['minecraft:air', 'minecraft:oak_planks'],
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
    emitGableTrussFraming(
      { ...t, emitStrut: (_, __, [x]) => samples.push(x) },
      g,
      t.profile,
      pane < 0 ? [] : [{ u0: pane, u1: pane, y0: 0, y1: 0 }],
    );
    assert.deepEqual(
      samples.filter((x) => x > 10 && x < 52),
      pane < 0 ? [16, 46] : pane === 3 ? [46] : [16],
    );
  }
}

import { emitGableWindows } from '../../src/compiler/structure/trim/trimGable';
import { indexRoofCandidates } from '../../src/compiler/structure/trim/trimCandidates';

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
      states: ['minecraft:air', 'minecraft:oak_planks', 'minecraft:oak_stairs'],
      voxels: publishReadonly(cells.slice()),
      openings: [{ room: 'hall', kind: 'window', wall: 'north', from: [x, 1, 0], to: [x, 1, 0] }],
    };
    const vents: number[] = [],
      jambs: number[] = [];
    const t = trimFixture(grid, ([u], _, spec, tile) => {
      if (tile === 'black_concrete') vents.push(u);
      if (spec.from[2] === -1.5 && spec.to[1] === 16) jambs.push(u);
      return 1;
    });
    const slopes = indexRoofCandidates(t.ctx).slopes;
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
      emitGableTrussFraming(t, { ...g, rows }, t.profile, [
        { u0: 3, u1: 3, y0: -10, y1: end, authored: true },
      ]);

      assert.deepEqual(
        jambs,
        Array.from({ length: Math.min(height, end + 1) }, (_, i) => [i, i]).flat(),
      );
      assert.deepEqual(lintels, end < height ? [height - 1] : []);
      assert.ok(reads < height * 15);
    }
  }
}
const ALL_ARCHES: readonly TrimArchKind[] = [
  'medieval',
  'fantasy',
  'rustic',
  'japanese',
  'nordic',
  'desert',
  'scifi',
  'modern',
  'dungeon',
  'gothic',
  'industrial',
  'postapoc',
];

const collectSlotTiles = (arch: TrimArchKind): readonly string[] => {
  const s = resolveTrimProfile(arch).slots;
  return [
    s.plinth.tile,
    s.plinth.capTile,
    ...(s.plinth.revealTile ? [s.plinth.revealTile] : []),
    s.frame.primaryTile,
    s.frame.shoeTile,
    s.frame.capitalTile,
    s.frame.beltTile,
    ...(s.frame.accentTile ? [s.frame.accentTile] : []),
    s.opening.jambTile,
    s.opening.headerTile,
    s.opening.keystoneTile,
    s.opening.sillTile,
    s.opening.mullionTile,
    s.opening.archTile,
    s.canopy.roofTile,
    s.canopy.trimTile,
    s.canopy.bracketTile,
    ...(s.canopy.accentTile ? [s.canopy.accentTile] : []),
    s.crown.ridgeBeamTile,
    s.crown.finialTile,
    s.crown.eaveTile,
    s.crown.bracketTile,
    s.crown.copingTile,
    s.crown.copingAccentTile,
    s.accent.pipeTile,
    s.accent.pipeBracketTile,
    s.accent.sconceFrameTile,
    s.accent.sconceGlowTile,
    s.accent.ventFrameTile,
    s.accent.ventGrilleTile,
  ];
};

const testAllTwelveCraftSlotProfiles = (): void => {
  for (const arch of ALL_ARCHES) {
    const prof = resolveTrimProfile(arch);
    for (const tile of collectSlotTiles(arch)) {
      assert.ok(isKnownTile(tile), `${arch} uses unknown tile "${tile}"`);
    }
    assert.ok(prof.slots.plinth.depth > 0 && prof.slots.plinth.height > 0);
    assert.ok(prof.slots.opening.recessDepth > 0 && prof.slots.opening.sillDepth > 0);
    assert.ok(prof.slots.canopy.projection >= 10 && prof.slots.canopy.projection <= 14);
  }
  assert.equal(resolveTrimProfile('rustic').slots.plinth.style, 'stepped_masonry');
  assert.equal(resolveTrimProfile('modern').slots.plinth.style, 'shadow_reveal');
  assert.equal(resolveTrimProfile('scifi').slots.plinth.style, 'armored_skirt');
  assert.equal(resolveTrimProfile('modern').slots.opening.windowAccent, 'brise_soleil');
  assert.equal(resolveTrimProfile('scifi').slots.opening.windowAccent, 'diagnostic_trim');
  assert.equal(resolveTrimProfile('gothic').slots.opening.headerStyle, 'keystone_arch');
  assert.equal(resolveTrimProfile('desert').slots.crown.parapetStyle, 'stepped_coping');
  assert.equal(
    resolveTrimProfile('scifi', { accentHex: '#ffaa38' }).slots.accent.sconceGlowTile,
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
    makeBuildingSource(
      'rustic_craft',
      'rustic',
      'gable',
      'minecraft:white_terracotta',
      'minecraft:oak_log[axis=y]',
    ),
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
    makeBuildingSource(
      'modern_craft',
      'modern',
      'flat_parapet',
      'minecraft:smooth_quartz',
      'minecraft:gray_concrete',
    ),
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
      'minecraft:light_gray_concrete',
      'minecraft:gray_concrete',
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
    makeBuildingSource(
      'desert_craft',
      'desert',
      'flat_parapet',
      'minecraft:terracotta',
      'minecraft:smooth_stone',
    ),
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
    makeBuildingSource(
      'gothic_craft',
      'gothic',
      'gable',
      'minecraft:stone_bricks',
      'minecraft:chiseled_stone_bricks',
    ),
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
  palette { stone = "minecraft:stone_bricks"; }
  floor ground { y = 0b; height = 4b; ${rooms.join(' ')} }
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
    const boxes = emitPlinthCourses({
      ctx: { grid, descriptors, parsedStates, maxY: 2 },
      profile: resolveTrimProfile('medieval'),
      emitBox: () => 1,
      emitStrut: () => 0,
    });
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

for (const arch of ALL_ARCHES) {
  const profile = resolveTrimProfile(arch);
  const { slots } = profile;
  for (const opening of [
    slots.opening,
    { ...slots.opening, headerDepth: 3.75, headerStyle: 'timber_lintel' as const },
  ]) {
    const grid = bareGrid([1, 3, 2], ['minecraft:stone']);
    grid.voxels[5] = 1;
    const { t, boxes } = trimProbe({
      ...grid,
      openings: [{ kind: 'door', room: 'entry', wall: 'north', from: [0, 0, 1], to: [0, 1, 1] }],
    });
    const ctx = { ...t, profile: { ...profile, slots: { ...slots, opening } } };
    emitWindowAndDoorTrims(ctx);
    const [lower, upper] = boxes.splice(0);
    assert.ok(lower && upper, arch);
    assert.deepEqual(lower.p, [0, 2, 1]);
    assert.deepEqual(upper.p, lower.p);
    assert.ok(lower.to[1] > 0 && upper.to[1] > lower.to[1]);
    assert.equal(lower.from[2], -opening.headerDepth);
    assert.equal(lower.to[1], upper.from[1]);
    emitEntryCanopies(ctx);
    const arms = boxes.filter((b) => b.from[0] === 0.5 && b.to[0] === 3);
    for (const arm of arms) assert.deepEqual(arm.p, upper.p);
    if (slots.canopy.style === 'none') assert.equal(arms.length, 0);
    else if (slots.canopy.style === 'flat_cantilever') {
      assert.equal(arms.length, 1);
      assert.equal(arms[0]!.from[1], upper.to[1], arch);
    } else {
      assert.equal(arms.length, 2);
      assert.equal(arms[0]!.to[2], upper.from[2], arch);
      assert.equal(arms[1]!.to[2], lower.from[2], arch);
      assert.equal(arms[0]!.from[1], upper.from[1]);
      assert.equal(arms[1]!.to[1], lower.to[1]);
    }
  }
}

{
  const grid = bareGrid([7, 4, 1], ['minecraft:stone']);
  for (const x of [0, 3]) {
    grid.voxels[14 + x] = 1;
    grid.voxels[8 + x] = 1;
  }
  const { t, boxes } = trimProbe({
    ...grid,
    floors: [{ name: 'upper', y: 2, height: 2 }],
    openings: [{ kind: 'arch', room: 'a', wall: 'north', from: [0, 1, 0], to: [0, 1, 0] }],
  });
  emitTrimBoxes(t.ctx, t.emitBox, t.emitStrut, t.profile);
  assert.ok(boxes.some((b) => b.from[1] === 9 && b.to[1] === 16 && b.p[1] === 1 && b.p[0] === 3));
  assert.ok(!boxes.some((b) => b.from[1] === 9 && b.to[1] === 16 && b.p[1] === 1 && b.p[0] === 0));
}

for (const tiles of [
  ['stone', 'bricks'],
  ['bricks', 'stone'],
]) {
  const grid = bareGrid(
    [6, 5, 1],
    ['minecraft:stone', 'minecraft:oak_stairs[facing=south,half=bottom]'],
  );
  grid.voxels.fill(1, 12, 18);
  grid.voxels.fill(2, 24);
  const room = fixture.interiors![0]!;
  const interiors = tiles.map((trim_tile, i) => ({
    ...room,
    room_id: String(i),
    input: {
      ...room.input,
      bounds_from: [3 * i, 0, 0] as const,
      bounds_to: [3 * i + 2, 4, 0] as const,
      architecture: { ...room.input.architecture, trim_tile },
    },
  }));
  const { t, boxes } = trimProbe({
    ...grid,
    interiors,
    floors: [
      { name: 'base', y: 0, height: 2 },
      { name: 'top', y: 2, height: 2 },
    ],
  });
  emitTrimBoxes(t.ctx, t.emitBox, t.emitStrut, t.profile);
  for (const y of [2, 4]) {
    const runs = boxes.filter(
      (b) => b.p[1] === y && b.from[2] < 0 && b.to[0] - b.from[0] >= 48 && tiles.includes(b.tile),
    );
    assert.deepEqual(
      runs.map((b) => b.tile),
      tiles,
    );
    assert.equal(runs[0]!.to[0], 48);
    assert.equal(runs[1]!.from[0], 0);
  }
}

for (const state of ['minecraft:oak_stairs[facing=south,half=bottom]', 'minecraft:bricks']) {
  for (const alias of [null, 'unseen']) {
    const grid = bareGrid([1, 6, 1], [state]);
    grid.voxels.fill(1, 1, 4);
    grid.customTags.fill(alias);
    const { t, boxes } = trimProbe(grid);
    emitTrimBoxes(t.ctx, t.emitBox, t.emitStrut, t.profile);
    assert.equal(boxes.length > 0, alias === null, state);
  }
}

for (const n of [4, 8]) {
  const grid = bareGrid([n * 6, 5, 5], ['minecraft:oak_planks']);
  grid.voxels.fill(1);
  let reads = 0;
  const rooms = Array.from({ length: n }, (_, i) => ({
    ...fixture.rooms[0]!,
    name: String(i),
    from: [6 * i, 0, 0] as const,
    to: [6 * i + 4, 4, 4] as const,
  }));
  const openings = rooms.map(({ from: [x] }) => ({
    kind: 'window' as const,
    room: 'neighbor',
    wall: 'north' as const,
    get from() {
      reads++;
      return [x + 2, 1, 0] as const;
    },
    to: [x + 2, 2, 0] as const,
  }));
  const { t, boxes } = trimProbe({ ...grid, rooms, openings });
  emitTimberBayFraming(t);
  const rails = boxes.filter((b) => b.from[2] < 0 && b.from[1] === 13 && b.p[1] === 1);
  assert.equal(rails.length, 2 * n);
  boxes.length = 0;
  emitFacadeAccents(t);
  assert.ok(boxes.length > 0);
  assert.ok(!boxes.some((b) => b.p[1] === 0 && b.from[2] < 0));
  assert.ok(reads <= n * 3);
}

for (const [n, hole, oct] of [
  [5, false, false],
  [10, false, false],
  [5, true, false],
  [5, false, true],
] as const) {
  const { t } = baseProbe(n, 0, hole, oct);
  const { grid } = t.ctx;
  let visits = 0;
  for (const dir of CARDINALS)
    for (const row of exposedBaseRows(grid, grid.rooms[0]!, dir).values()) visits += row.size;
  assert.equal(visits, n * 4 + (hole ? 4 : 0));
}

for (const [offset, hole, oct] of [
  [0, false, false],
  [1, false, false],
  [0, true, false],
  [0, false, true],
] as const) {
  const { t, boxes } = baseProbe(5, offset, hole, oct);
  const count = emitPlinthCourses(t);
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
