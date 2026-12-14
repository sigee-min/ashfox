import { testSurfaceCatalog } from '../support/look';
import { assertRoofParity, assertSparseRoof } from '../support/rooftrim';
import assert from 'node:assert/strict';
import { buildStructureBakedMesh } from '../../src/index';
import { assertOpeningTrim } from '../support/openingtrim';
import { compileOne, makeBuildingSource, validateGlb } from '../support/trimfixture';

const roofSource = makeBuildingSource(
  'azimuth_lodge',
  'rustic',
  'gable',
  'minecraft:white_terracotta',
  'minecraft:oak_log[axis=y]',
);
for (const axis of ['x', 'z'] as const) {
  const { grid } = compileOne(roofSource.replace('axis = x;', 'axis = ' + axis + ';'));
  assertRoofParity(grid, axis);
  if (axis === 'x') assertSparseRoof(grid);
}

const courtyard = makeBuildingSource(
  'saffron_court',
  'gothic',
  'gable',
  'minecraft:stone_bricks',
  'minecraft:chiseled_stone_bricks',
).replace('hall.west', 'hall.north');
for (const width of [2, 3]) {
  const source = courtyard.replaceAll('width = 2b', `width = ${width}b`);
  assertOpeningTrim(compileOne(source, 'saffron_court.ashfox').grid, width);
}

const maxMeshY = (mesh: ReturnType<typeof buildStructureBakedMesh>): number => {
  let peak = -Infinity;
  for (const batch of mesh.batches) {
    for (let i = 1; i < batch.positions.length; i += 3) {
      if (batch.positions[i]! > peak) peak = batch.positions[i]!;
    }
  }
  return peak;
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
  const cutaway = buildStructureBakedMesh(
    testSurfaceCatalog,
    clearDoor.grid,
    clearDoor.lighting,
    clearDoor.customModels,
    { cutawayY: 4 },
  );
  assert.ok(maxMeshY(cutaway) <= 4.0001, `cutaway trim exceeded maxY=4: ${maxMeshY(cutaway)}`);
  const rebuilt = buildStructureBakedMesh(
    testSurfaceCatalog,
    clearDoor.grid,
    clearDoor.lighting,
    clearDoor.customModels,
  );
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

const testConnectedFrameGraphAndOrientedGableStruts = async (): Promise<void> => {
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

const main = async (): Promise<void> => {
  testCanopyClearanceAndCutawaySafety();
  await testConnectedFrameGraphAndOrientedGableStruts();
  console.log('ashfox trim mesh tests ok');
};

const pending = main().catch((err) => {
  console.error(err);
  process.exit(1);
});
const bucket = (globalThis as { __ashfoxEngineTestPromises?: Promise<unknown>[] })
  .__ashfoxEngineTestPromises;
if (Array.isArray(bucket)) bucket.push(pending);
