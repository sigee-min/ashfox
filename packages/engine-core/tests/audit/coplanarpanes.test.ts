import { cell } from '../support/blocks';
import { testSurfaceCatalog } from '../support/look';
import { testStructureCatalog } from '../support/look';
import assert from 'node:assert/strict';
import { buildStructureBakedMesh, compileStructureUnits, parseStructureSource } from '../../src';
import type { LocalBoxSpec } from '../../src/compiler/structure/mesh/subvoxelBox';
import { describeBlockState } from '../../src/compiler/structure/tiles/blocks';
import { cacheBlockState } from '../../src/compiler/structure/mesh/faceTexture';

import { createShapeLookup } from '../../src/compiler/structure/mesh/shapeLookup';
import { isBoxBoundaryOccluded } from '../../src/compiler/structure/mesh/greedyMask';
import { DIRS6 } from '../../src/compiler/structure/gridQuery';

import { blockCollisionBoxes } from '../../src/compiler/structure/meta/collisionBoxes';

import { resolveStructureTrimProfile } from '../../src/compiler/structure/trim/roomTrim';
import type { StructureGrid } from '../../src/compiler/structure/contract';

const structureGrid = (source: string): StructureGrid => {
  const path = 'pane.ashfox';
  return compileStructureUnits(
    testStructureCatalog,
    path,
    new Map([[path, parseStructureSource(source, path)]]),
    {},
    (_o, s) => s,
  ).grid;
};

const paneGrid = (width: number, state: string): StructureGrid =>
  structureGrid(`ashfox 1 structure panes { size = (${width}b, 3b, 3b);
    box { from = (0b, 1b, 1b); to = (${width - 1}b, 1b, 1b); block = "minecraft:${state}"; }
  }`);

const enclosed = (grid: StructureGrid): StructureGrid => ({
  ...grid,
  rooms: [
    {
      name: 'room',
      kind: 'living',
      acousticSpace: 'small_chamber',
      from: [0, 0, 0],
      to: [2, 2, 2],
      enclosed: true,
    },
  ],
});

const isolated = paneGrid(1, 'glass_pane');
for (const grid of [isolated, enclosed(isolated)]) {
  const mesh = buildStructureBakedMesh(
    testSurfaceCatalog,
    grid,
    { size: grid.size, sky: new Uint8Array(9).fill(255) },
    {},
  );
  assert.deepEqual(
    mesh.batches.map((b) => [b.layer, b.indices.length]),
    [[grid === isolated ? 'cutout' : 'emissive', 36]],
  );
  const state = grid.states[grid.voxels[4]!]!;
  assert.deepEqual(blockCollisionBoxes(describeBlockState(state), cacheBlockState(state)), [
    { from: [7, 0, 7], to: [9, 16, 9] },
  ]);
}

const wallRecipes = (width: number, state: string) => {
  const grid = enclosed(paneGrid(width, state));
  const descriptors = grid.states.map(describeBlockState);
  let builds = 0;
  const parsedStates = grid.states.map((state) => {
    const cached = cacheBlockState(state);
    return {
      ...cached,
      get parsed() {
        builds++;
        return cached.parsed;
      },
    };
  });
  const boxesAt = createShapeLookup(
    { grid, descriptors, parsedStates },
    resolveStructureTrimProfile(grid),
  );
  const variants = new Set<readonly LocalBoxSpec[]>();
  const east = DIRS6.indexOf('east');
  for (let x = 0; x < width; x++) {
    const v = grid.voxels[4 * width + x]!;
    const pieces = boxesAt(v, x, 1, 1);
    variants.add(pieces);
    for (const piece of pieces) {
      if (piece.to[0] !== 16) continue;
      const hidden = isBoxBoundaryOccluded(
        grid,
        descriptors,
        3,
        'pane',
        boxesAt,
        piece,
        x,
        1,
        1,
        east,
      );
      assert.equal(hidden, x + 1 < width);
    }
    assert.equal(boxesAt(v, x, 1, 1), pieces);
    assert.equal(
      pieces.some((b) => b.emissive),
      state === 'glass_pane' && x <= 3,
    );
  }
  // West and east ends plus a straight run split by the room halo. Bars ignore glow.
  assert.equal(variants.size, state === 'glass_pane' ? 4 : 3);
  assert.equal(builds, variants.size);
  return boxesAt(grid.voxels[4 * width + 1]!, 1, 1, 1);
};
const firstWall = wallRecipes(8, 'glass_pane');
const secondWall = wallRecipes(16, 'glass_pane');
assert.notEqual(firstWall, secondWall);
assert.deepEqual(firstWall, secondWall);
assert.ok(wallRecipes(8, 'iron_bars').every((b) => !b.tileOverride));

// Same state and glow across a room boundary. Only the mullion tile changes.
const testPaneTrim = () => {
  const room = structureGrid(`ashfox 1 structure trim {
    size = (16b, 6b, 9b);
    palette { wall = "minecraft:stone_bricks"; floor = "minecraft:oak_planks"; }
    floor f0 {
      y = 0b; height = 5b;
      room a {
        from = (1b, 1b); size = (6b, 6b); kind = living;
        floor = floor; wall = wall; ceiling = floor;
        interior { dna { arch = rustic; } architecture { trim_tile = "polished_andesite"; } }
      }
    }
  }`);
  const grid = {
    ...room,
    rooms: [],
    states: ['minecraft:air', 'minecraft:glass_pane[east=true,west=true]'].map(cell),
  };
  const descriptors = grid.states.map(describeBlockState);
  const parsedStates = grid.states.map(cacheBlockState);
  const boxesAt = createShapeLookup(
    { grid, descriptors, parsedStates },
    resolveStructureTrimProfile(grid, { trimTile: 'riveted_iron' }),
  );
  const inside = boxesAt(1, 3, 2, 3);
  const outside = boxesAt(1, 12, 2, 3);
  assert.ok(inside.some((b) => b.tileOverride === 'polished_andesite'));
  assert.ok(outside.some((b) => b.tileOverride === 'riveted_iron'));
  assert.equal(boxesAt(1, 4, 2, 3), inside);
  assert.throws(() => boxesAt(0, 0, 0, 0), /no sub-block box builder/);
  assert.equal(boxesAt(1, 12, 2, 3), outside);
};
testPaneTrim();
