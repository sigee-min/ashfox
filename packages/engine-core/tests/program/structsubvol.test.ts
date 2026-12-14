import { literal } from '../support/blocks';
import { testStructureCatalog } from '../support/look';
import assert from 'node:assert/strict';
import path from 'node:path';
import { StructureInputError, compileStructureUnits, parseStructureSource } from '../../src/index';

const rel = (owner: string, spec: string): string =>
  path.posix.normalize(path.posix.join(path.posix.dirname(owner), spec));

const compileInline = (src: string) =>
  compileStructureUnits(
    testStructureCatalog,
    'subterranean_vol.ashfox',
    new Map([['subterranean_vol.ashfox', parseStructureSource(src, 'subterranean_vol.ashfox')]]),
    {},
    rel,
  );

const makeSubterraneanSrc = (
  w: number,
  h: number,
  d: number,
  floorY: number,
  withRoom = false,
): string => `ashfox 1 structure sub_vol_test {
  size = (${w}b, ${h}b, ${d}b);
  palette {
    ${withRoom ? 'stone = "minecraft:stone_bricks";' : ''}
  }
  floor basement {
    y = ${floorY}b; height = 4b;
    ${
      withRoom
        ? 'room cellar { from = (1b, 1b); size = (3b, 3b); kind = storage; floor = stone; wall = stone; ceiling = stone; }'
        : ''
    }
  }
}`;

const assertStructureSizeError = (src: string, label: string): void => {
  assert.throws(
    () => compileInline(src),
    (err: unknown) => err instanceof StructureInputError && err.detail.code === 'structure.size',
    `Expected StructureInputError(structure.size) for ${label}`,
  );
};

const testExtremeNegativeOriginYFailsBeforeAllocation = (): void => {
  assertStructureSizeError(
    makeSubterraneanSrc(1, 4, 1, -1_000_000_000),
    'extreme negative originY (-1e9)',
  );
  assertStructureSizeError(
    makeSubterraneanSrc(1, 4, 1, -9_000_000_000_000_000),
    'near-MIN_SAFE_INTEGER negative originY',
  );
};

const testExactDimAndVolumeBoundaries = (): void => {
  const atDimLimit = compileInline(makeSubterraneanSrc(5, 92, 5, -4, true));
  assert.deepEqual(atDimLimit.grid.size, [5, 96, 5]);
  assert.equal(atDimLimit.grid.originY, -4);

  assertStructureSizeError(
    makeSubterraneanSrc(5, 92, 5, -5, true),
    'effective height MAX_STRUCTURE_DIM + 1 (97)',
  );

  const atVolumeLimit = compileInline(makeSubterraneanSrc(64, 31, 64, -1, true));
  assert.deepEqual(atVolumeLimit.grid.size, [64, 32, 64]);
  assert.equal(atVolumeLimit.grid.originY, -1);
  assert.equal(atVolumeLimit.grid.voxels.length, 131_072);

  assertStructureSizeError(
    makeSubterraneanSrc(64, 31, 64, -2, true),
    'effective volume exceeding MAX_STRUCTURE_VOLUME (135168)',
  );
  assertStructureSizeError(
    makeSubterraneanSrc(96, 16, 85, -1, true),
    'effective volume exceeding MAX_STRUCTURE_VOLUME with valid dims (138720)',
  );
};

const testValidSubterraneanPreservesOriginAndGrid = (): void => {
  const src = `ashfox 1 structure sub_valid_test {
    size = (9b, 8b, 9b);
    palette {
      stone = "minecraft:stone_bricks";
      oak = "minecraft:oak_planks";
    }
    floor basement {
      y = -4b; height = 4b;
      room cellar {
        from = (1b, 1b); size = (5b, 5b); kind = storage;
        floor = stone; wall = stone; ceiling = stone;
      }
    }
    floor ground {
      y = 0b; height = 4b;
      room hall {
        from = (1b, 1b); size = (5b, 5b); kind = living;
        floor = oak; wall = oak; ceiling = oak;
      }
    }
  }`;
  const compiled = compileInline(src);
  const { grid } = compiled;
  assert.equal(grid.originY, -4);
  assert.deepEqual(grid.size, [9, 12, 9]);
  assert.equal(grid.voxels.length, 9 * 12 * 9);
  const [w, , d] = grid.size;
  const voxelAt = (x: number, y: number, z: number): string =>
    literal(grid.states[grid.voxels[(y * d + z) * w + x] ?? 0]!) ?? 'minecraft:air';
  assert.equal(voxelAt(2, 0, 2), 'minecraft:stone_bricks');
  assert.equal(voxelAt(2, 4, 2), 'minecraft:oak_planks');
  assert.equal(grid.floors.length, 2);
};

testExtremeNegativeOriginYFailsBeforeAllocation();
testExactDimAndVolumeBoundaries();
testValidSubterraneanPreservesOriginAndGrid();
console.log('ashfox subterranean structure volume boundary tests ok');
