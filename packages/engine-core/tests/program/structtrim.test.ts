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
    assert.equal(boxes, 15 * count);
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
