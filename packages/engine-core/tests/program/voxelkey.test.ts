import assert from 'node:assert/strict';
import {
  packCellKey,
  packVoxelKey,
  unpackCellKey,
  unpackVoxelKey,
} from '../../src/compiler/structure/tiles/voxelKey';

const testVoxelKey3dBoundariesAndNegatives = (): void => {
  const samples: readonly [number, number, number][] = [
    [0, 0, 0],
    [-1, -1, -1],
    [1, 0, -1],
    [-1, 0, 1],
    [-131072, -65536, -131072],
    [131071, 65535, 131071],
    [-131072, 65535, 0],
    [131071, -65536, 0],
    [0, -65536, 131071],
    [-512, 255, 1024],
    [1024, -255, -512],
  ];
  const seen = new Set<number>();
  for (const [x, y, z] of samples) {
    const key = packVoxelKey(x, y, z);
    assert.ok(Number.isSafeInteger(key), `Key ${key} must be safe integer`);
    assert.equal(seen.has(key), false, `Collision at (${x},${y},${z})`);
    seen.add(key);
    assert.deepEqual(unpackVoxelKey(key), [x, y, z]);
  }
  assert.equal(packVoxelKey(-131072, -65536, -131072), 0);
  assert.equal(packVoxelKey(131071, 65535, 131071), Number.MAX_SAFE_INTEGER);
};

const testVoxelKey3dZeroCollisionsGrid = (): void => {
  const seen = new Set<number>();
  let expected = 0;
  for (let x = -6; x <= 6; x += 1) {
    for (let y = -4; y <= 4; y += 1) {
      for (let z = -6; z <= 6; z += 1) {
        const key = packVoxelKey(x, y, z);
        assert.equal(seen.has(key), false);
        seen.add(key);
        expected += 1;
      }
    }
  }
  assert.equal(seen.size, expected);
};

const testVoxelKey3dRejectsOutOfRangeOrNonInt = (): void => {
  assert.throws(() => packVoxelKey(-131073, 0, 0), RangeError);
  assert.throws(() => packVoxelKey(131072, 0, 0), RangeError);
  assert.throws(() => packVoxelKey(0, -65537, 0), RangeError);
  assert.throws(() => packVoxelKey(0, 65536, 0), RangeError);
  assert.throws(() => packVoxelKey(0, 0, -131073), RangeError);
  assert.throws(() => packVoxelKey(0, 0, 131072), RangeError);
  assert.throws(() => packVoxelKey(1.5, 0, 0), RangeError);
};

const testCellKey2d = (): void => {
  const samples: readonly [number, number][] = [
    [0, 0],
    [-1, 1],
    [1, -1],
    [-33554432, -33554432],
    [33554431, 33554431],
    [-33554432, 33554431],
    [33554431, -33554432],
  ];
  const seen = new Set<number>();
  for (const [x, z] of samples) {
    const key = packCellKey(x, z);
    assert.ok(Number.isSafeInteger(key));
    assert.equal(seen.has(key), false);
    seen.add(key);
    assert.deepEqual(unpackCellKey(key), [x, z]);
  }
  assert.throws(() => packCellKey(-33554433, 0), RangeError);
  assert.throws(() => packCellKey(0, 33554432), RangeError);
};

testVoxelKey3dBoundariesAndNegatives();
testVoxelKey3dZeroCollisionsGrid();
testVoxelKey3dRejectsOutOfRangeOrNonInt();
testCellKey2d();
