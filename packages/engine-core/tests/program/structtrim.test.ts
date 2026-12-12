import assert from 'node:assert/strict';
import {
  buildStructureBakedMesh,
  compileStructureUnits,
  exportStructureGltfResolved,
  parseStructureSource,
  type StructureSourceUnit,
} from '../../src/index';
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
import { testStructureSource } from '../support/structuresource';

const validator = require('gltf-validator');

const relPosix = (_owner: string, spec: string): string => spec;

const compileOne = (src: string, file = 'test.ashfox') => {
  const units = new Map<string, StructureSourceUnit>([[file, parseStructureSource(src, file)]]);
  return compileStructureUnits(file, units, {}, relPosix);
};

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

const makeBuildingSource = (
  id: string,
  arch: 'rustic' | 'modern' | 'scifi' | 'desert' | 'gothic',
  roofStyle: 'gable' | 'flat_parapet' | 'armored_bulkhead',
  wall: string,
  trimBlock: string,
  blockedDoor = false,
): string => `ashfox 1
structure ${id} {
  density = 2;
  seed = 42;
  size = (15b, 14b, 15b);
  palette {
    wall = "${wall}";
    frame = "${trimBlock}";
    floor = "minecraft:smooth_stone";
    glass = "minecraft:glass_pane";
    stair = "minecraft:deepslate_tile_stairs";
    ridge = "minecraft:deepslate_tile_slab[type=bottom]";
    door = "minecraft:oak_door[facing=north,half=lower,hinge=left,open=false]";
  }
  floor f0 {
    y = 0b; height = 5b;
    room hall {
      from = (2b, 2b); size = (11b, 9b); kind = living;
      plinth = frame; floor = floor; wall = wall; frame = frame; ceiling = frame;
      interior { dna { arch = ${arch}; } pendant room_lamp { on = center; drop = 0.75; } }
    }
    facade hall.south { door { at = center; width = 1b; height = 2b; block = door; } }
    facade hall.east { window { at = center; width = 2b; height = 2b; y_offset = 1b; glass = glass; } }
    facade hall.west { window { at = center; width = 2b; height = 2b; y_offset = 1b; glass = glass; } }
  }
  roof {
    on = hall;
    style = ${roofStyle};
    axis = x;
    overhang = 1b;
    stair = stair;
    trim = frame;
    ridge = ridge;
    gable = wall;
  }
  ${blockedDoor ? 'box { from = (6b, 1b, 11b); to = (8b, 4b, 12b); block = frame; }' : ''}
}`;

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

const validateGlb = async (product: ReturnType<typeof compileOne>, name: string): Promise<void> => {
  const bundle = await exportStructureGltfResolved(product, name, testStructureSource(name));
  const glb = bundle.files.find((f) => f.path === `${name}.glb`);
  assert.ok(glb?.kind === 'binary');
  const rep = await validator.validateBytes(glb.data, {
    externalResourceFunction: async () => {
      throw new Error('GLB must be self-contained');
    },
  });
  assert.equal(rep.issues.numErrors, 0, JSON.stringify(rep.issues));
};

const maxMeshY = (mesh: ReturnType<typeof buildStructureBakedMesh>): number => {
  let peak = -Infinity;
  for (const batch of mesh.batches) {
    for (let i = 1; i < batch.positions.length; i += 3) {
      if (batch.positions[i]! > peak) peak = batch.positions[i]!;
    }
  }
  return peak;
};

const testDiverseStyleTrimEmissionAndGlb = async (): Promise<void> => {
  const craft = (
    arch: Parameters<typeof makeBuildingSource>[1],
    roof: Parameters<typeof makeBuildingSource>[2],
    wall: string,
    trim: string,
  ) =>
    compileOne(
      makeBuildingSource(`${arch}_craft`, arch, roof, `minecraft:${wall}`, `minecraft:${trim}`),
      `${arch}_craft.ashfox`,
    );
  const rustic = craft('rustic', 'gable', 'white_terracotta', 'oak_log[axis=y]');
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

  const modern = craft('modern', 'flat_parapet', 'smooth_quartz', 'gray_concrete');
  assert.ok((modern.bakedMesh.trimCount ?? 0) > 80);
  const modernTiles = emittedTrimTileKeys(modern);
  assert.ok(modernTiles.has('opaque:concrete_coping'));
  assert.ok(modernTiles.has('opaque:anodized_mullion'));
  assert.ok(modernTiles.has('emissive:window_glow'));
  await validateGlb(modern, 'modern_craft');

  const scifi = craft('scifi', 'armored_bulkhead', 'light_gray_concrete', 'gray_concrete');
  assert.ok((scifi.bakedMesh.trimCount ?? 0) > 80);
  const scifiTiles = emittedTrimTileKeys(scifi);
  assert.ok(scifiTiles.has('opaque:scifi_rib'));
  assert.ok(scifiTiles.has('emissive:scifi_led_cyan'));
  await validateGlb(scifi, 'scifi_craft');

  const desert = craft('desert', 'flat_parapet', 'terracotta', 'smooth_stone');
  assert.ok((desert.bakedMesh.trimCount ?? 0) > 60);
  const desertTiles = emittedTrimTileKeys(desert);
  assert.ok(desertTiles.has('opaque:terracotta'));
  assert.ok(desertTiles.has('opaque:smooth_stone'));
  await validateGlb(desert, 'desert_craft');

  const gothic = craft('gothic', 'gable', 'stone_bricks', 'chiseled_stone_bricks');
  assert.ok((gothic.bakedMesh.trimCount ?? 0) > 80);
  const gothicTiles = emittedTrimTileKeys(gothic);
  assert.ok(gothicTiles.has('opaque:weathered_stone'));
  assert.ok(gothicTiles.has('opaque:chiseled_stone_bricks'));
  assert.ok(gothicTiles.has('emissive:soul_lantern'));
  await validateGlb(gothic, 'gothic_craft');
};

const hasBatchVertexInside = (
  mesh: ReturnType<typeof buildStructureBakedMesh>,
  x0: number,
  x1: number,
  y0: number,
  y1: number,
  z0: number,
  z1: number,
): boolean => {
  for (const b of mesh.batches) {
    for (let i = 0; i < b.positions.length; i += 3) {
      const [x, y, z] = [b.positions[i]!, b.positions[i + 1]!, b.positions[i + 2]!];
      if (x > x0 && x < x1 && y > y0 && y < y1 && z > z0 && z < z1) return true;
    }
  }
  return false;
};

const hasDownwardQuadAtY = (
  mesh: ReturnType<typeof buildStructureBakedMesh>,
  yTarget: number,
): boolean => {
  for (const b of mesh.batches) {
    for (let i = 0; i < b.positions.length; i += 3) {
      if (Math.abs(b.positions[i + 1]! - yTarget) < 1e-4 && b.normals[i + 1]! < -0.9) return true;
    }
  }
  return false;
};

const testCanopyClearanceAndCutawaySafety = (): void => {
  const clearDoor = compileOne(
    makeBuildingSource(
      'clear_canopy',
      'modern',
      'flat_parapet',
      'minecraft:smooth_quartz',
      'minecraft:gray_concrete',
      false,
    ),
    'clear_canopy.ashfox',
  );
  const blockedDoor = compileOne(
    makeBuildingSource(
      'blocked_canopy',
      'modern',
      'flat_parapet',
      'minecraft:smooth_quartz',
      'minecraft:gray_concrete',
      true,
    ),
    'blocked_canopy.ashfox',
  );
  assert.ok(
    (clearDoor.bakedMesh.trimCount ?? 0) > (blockedDoor.bakedMesh.trimCount ?? 0),
    'clear door emits canopy and sconces that blocked door skips safely',
  );
  const [w, _h, d] = blockedDoor.grid.size;
  assert.equal(
    hasBatchVertexInside(
      blockedDoor.bakedMesh,
      6 - w / 2 + 0.05,
      9 - w / 2 - 0.05,
      1.05,
      4.95,
      11 - d / 2 + 0.05,
      13 - d / 2 - 0.05,
    ),
    false,
    'blocked door canopy/trims must never clip inside blocking solid obstacle',
  );
  assert.ok(
    hasDownwardQuadAtY(clearDoor.bakedMesh, 3 + 4.6 / 16),
    'modern flat_cantilever canopy brackets must preserve exposed underside face',
  );
  // Cutaway at y=4 must never emit trim geometry above y=4.0
  const cutaway = buildStructureBakedMesh(clearDoor.grid, clearDoor.lighting, {}, { cutawayY: 4 });
  assert.ok(maxMeshY(cutaway) <= 4.0001, `cutaway trim exceeded maxY=4: ${maxMeshY(cutaway)}`);
  const rebuilt = buildStructureBakedMesh(clearDoor.grid, clearDoor.lighting, {});
  assert.equal(rebuilt.trimCount, clearDoor.bakedMesh.trimCount);
};

const hasNonAxisAlignedGableTimber = (
  mesh: ReturnType<typeof buildStructureBakedMesh>,
  minY: number,
): boolean => {
  for (const b of mesh.batches) {
    if (b.layer !== 'opaque') continue;
    for (let i = 0; i < b.indices.length; i += 3) {
      const ia = b.indices[i]! * 3;
      const ya = b.positions[ia + 1]!;
      if (ya < minY) continue;
      const nx = Math.abs(b.normals[ia]!);
      const ny = Math.abs(b.normals[ia + 1]!);
      const nz = Math.abs(b.normals[ia + 2]!);
      const aligned = nx > 0.99 || ny > 0.99 || nz > 0.99;
      if (!aligned) return true;
    }
  }
  return false;
};

const testConnectedFrameGraphAndOrientedGableStruts = async (): Promise<void> => {
  const jettySrc = `ashfox 1
structure frame_graph_test {
  density = 2; seed = 42; size = (15b, 16b, 15b);
  palette {
    plaster = "minecraft:white_terracotta";
    planks = "minecraft:oak_planks";
    stone = "minecraft:stone_bricks";
    glass = "minecraft:glass_pane";
    roof = "minecraft:spruce_stairs";
    ridge = "minecraft:spruce_slab[type=bottom]";
    door = "minecraft:oak_door[facing=north,half=lower,hinge=left,open=false]";
  }
  floor ground {
    y = 0b; height = 4b;
    room r0 { from = (2b, 2b); size = (11b, 9b); kind = living; plinth = stone; floor = planks; wall = stone; ceiling = planks; }
    facade r0.south { door { at = 3b; width = 1b; height = 2b; block = door; } }
  }
  floor upper {
    y = 4b; height = 4b; jetty_s = 1b; jetty_n = 1b;
    room r1 { from = (2b, 2b); size = (11b, 9b); kind = living; floor = planks; wall = plaster; ceiling = planks; }
    facade r1.south { window { at = 2b; width = 1b; height = 2b; y_offset = 1b; glass = glass; } }
  }
  roof { on = r1; style = gable; axis = z; overhang = 1b; pitch = steep; stair = roof; ridge = ridge; gable = plaster; }
  box { from = (7b, 9b, 1b); to = (7b, 10b, 1b); block = glass; }
}`;
  const fg = compileOne(jettySrc, 'fg.ashfox');
  const [fw, , fd] = fg.grid.size;
  // Continuous jetty belt wraps exposed convex corner at (x=2, y=4, z=11) past the wall edge.
  assert.ok(
    hasBatchVertexInside(
      fg.bakedMesh,
      2 - fw / 2 - 0.25,
      2 - fw / 2 - 0.005,
      4.01,
      4.35,
      11 - fd / 2 + 0.99,
      11 - fd / 2 + 1.25,
    ),
    'jetty belt course must wrap around exposed convex corner without 1b gap',
  );
  // King studs frame the window [4, 6] and symmetric intermediate bay stud sits centered at x=9 [9.38..9.62].
  for (const sx of [4, 6, 9]) {
    assert.ok(
      hasBatchVertexInside(
        fg.bakedMesh,
        sx - fw / 2 + 0.35,
        sx - fw / 2 + 0.65,
        5.2,
        6.8,
        11 - fd / 2 + 1.005,
        11 - fd / 2 + 1.25,
      ),
      `expected continuous vertical stud at x=${sx}`,
    );
  }
  // True non-axis-aligned oriented 3D timber struts must exist in gable (y >= 8).
  assert.ok(
    hasNonAxisAlignedGableTimber(fg.bakedMesh, 8.0),
    'gable truss must emit true oriented non-axis-aligned 3D timber struts',
  );
  // Struts must stay clear of north gable window interior (x=7, y=9..10, z=1).
  assert.equal(
    hasBatchVertexInside(
      fg.bakedMesh,
      7 - fw / 2 + 0.25,
      8 - fw / 2 - 0.25,
      9.2,
      10.7,
      1 - fd / 2 - 0.25,
      1 - fd / 2 - 0.005,
    ),
    false,
    'gable opening interior must remain clear of intersecting strut vertices',
  );
  await validateGlb(fg, 'frame_graph_test');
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
  await testDiverseStyleTrimEmissionAndGlb();
  testCanopyClearanceAndCutawaySafety();
  await testConnectedFrameGraphAndOrientedGableStruts();
  console.log('ashfox facade craft slots and trim tests ok');
};

const pending = main().catch((err) => {
  console.error(err);
  process.exit(1);
});
const bucket = (globalThis as { __ashfoxEngineTestPromises?: Promise<unknown>[] })
  .__ashfoxEngineTestPromises;
if (Array.isArray(bucket)) bucket.push(pending);
