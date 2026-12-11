import assert from 'node:assert/strict';
import type { CirculationSpine } from '../../src/compiler/structure/interior/circulation';
import type {
  InteriorPropSpec,
  InteriorRoomInput,
} from '../../src/compiler/structure/interior/contract';
import { WALL_BACKED_KINDS } from '../../src/compiler/structure/interior/facingEnv';
import { hashSeed01 } from '../../src/compiler/structure/interior/propsGeo';
import {
  findCandidatePlacement,
  resolveGroupDeltaForSpec,
} from '../../src/compiler/structure/interior/solverPlace';
import {
  propFitsBounds,
  propFootprintCoords,
} from '../../src/compiler/structure/interior/propFootprint';
import {
  DIRS_4,
  addOccupied,
  isCellBlockedAt,
  propSpanY,
  resolveZoneRect,
  type OccupiedMap,
  type ReadonlyOccupiedMap,
} from '../../src/compiler/structure/interior/zoneRect';
import { testStructure } from '../support/interior';
import { packCellKey } from '../../src/compiler/structure/tiles/voxelKey';

const EMPTY_SPINE: CirculationSpine = {
  spineCells: new Set<number>(),
  lockedMap: new Map(),
};

const makeRoom = (dim: number, seed: number): InteriorRoomInput => ({
  room_id: `room_${dim}_${seed}`,
  kind: 'hall',
  style_dna: { arch: 'rustic', furn: 'rustic', mood: 'warm_hearth', organic: 0 },
  architecture: { floor_pattern: 'plank', baseboard: 'none', wainscot: 'none', ceiling: 'flat' },
  bounds_from: [0, 0, 0],
  bounds_to: [dim, 5, dim],
  openings: [],
  volumes: [],
  seed,
});

class CountingMap<K, V> extends Map<K, V> {
  gets = 0;

  override get(key: K): V | undefined {
    this.gets += 1;
    return super.get(key);
  }
}

const referenceFallbackPlacement = (
  spec: InteriorPropSpec,
  ax: number,
  az: number,
  room: InteriorRoomInput,
  occupied: OccupiedMap,
  doorClear: ReadonlyOccupiedMap,
  stairCells: ReadonlyOccupiedMap,
): {
  readonly placement: readonly [number, number];
  readonly candidates: readonly [number, number, number][];
} => {
  const bounds = resolveZoneRect(room, spec.zone_id);
  const span = propSpanY(spec);
  const [sx, sz] = [Math.round(ax), Math.round(az)];
  const candidates: [number, number, number][] = [];
  for (let z = bounds.z0; z <= bounds.z1; z += 1) {
    for (let x = bounds.x0; x <= bounds.x1; x += 1) {
      if (!propFitsBounds(spec, x, z, bounds)) continue;
      const coords = propFootprintCoords(spec, x, z, bounds);
      const blocked = coords.some(([cx, cz]) => {
        const k = packCellKey(cx, cz);
        return (
          isCellBlockedAt(stairCells, k, span) ||
          isCellBlockedAt(occupied, k, span) ||
          isCellBlockedAt(doorClear, k, span)
        );
      });
      if (blocked) continue;
      const hasOpen = DIRS_4.some(([dx, dz]) => {
        const [nx, nz] = [x + dx, z + dz];
        if (nx < bounds.x0 || nx > bounds.x1 || nz < bounds.z0 || nz > bounds.z1) return false;
        return !isCellBlockedAt(occupied, packCellKey(nx, nz), span);
      });
      const hugsWall = x === bounds.x0 || x === bounds.x1 || z === bounds.z0 || z === bounds.z1;
      const pen = (hasOpen ? 0 : 25) + (WALL_BACKED_KINDS.has(spec.kind) && !hugsWall ? 6 : 0);
      const dist =
        Math.abs(x - sx) +
        Math.abs(z - sz) +
        pen +
        hashSeed01(room.seed, `${spec.id}:${x},${z}`) * 0.1;
      candidates.push([dist, x, z]);
    }
  }
  candidates.sort((a, b) => a[0] - b[0]);
  return {
    placement: candidates.length > 0 ? [candidates[0]![1], candidates[0]![2]] : [ax, az],
    candidates,
  };
};

const withSortCounter = <T>(fn: () => T): { readonly result: T; readonly sortCalls: number } => {
  let sortCalls = 0;
  const originalSort = Array.prototype.sort;
  Array.prototype.sort = function sortSpy(compareFn?: (a: unknown, b: unknown) => number) {
    sortCalls += 1;
    return originalSort.call(this, compareFn);
  };
  try {
    return { result: fn(), sortCalls };
  } finally {
    Array.prototype.sort = originalSort;
  }
};

const testFastPathAndNoCandidate = (): void => {
  const room = makeRoom(10, 7);
  const spec: InteriorPropSpec = {
    id: 'chair_fast',
    kind: 'chair',
    at: [5, 1, 5],
    facing: 'north',
  };
  const occupied: OccupiedMap = new Map();
  const empty: ReadonlyOccupiedMap = new Map();

  const fast = findCandidatePlacement(
    spec,
    5,
    5,
    room,
    testStructure(room, []),
    { clearance: occupied, bodies: new Map() },
    new Map(),
    empty,
    EMPTY_SPINE,
  );
  assert.deepEqual(fast, [5, 5], 'unblocked anchor with zero critical penalty takes fast path');

  for (let z = 1; z <= 9; z += 1) {
    for (let x = 1; x <= 9; x += 1) addOccupied(occupied, packCellKey(x, z), 0, 4);
  }
  const fallback = findCandidatePlacement(
    spec,
    5,
    5,
    room,
    testStructure(room, []),
    { clearance: occupied, bodies: new Map() },
    new Map(),
    empty,
    EMPTY_SPINE,
  );
  assert.equal(fallback, undefined, 'fully blocked room has no placement');
};

const testDenseAndSparseParityWithReferenceSort = (): void => {
  const empty: ReadonlyOccupiedMap = new Map();
  const specs: readonly InteriorPropSpec[] = [
    { id: 'chair_a', kind: 'chair', at: [6, 1, 6], facing: 'north' },
    { id: 'shelf_b', kind: 'cabinet', at: [6, 1, 6], facing: 'south' },
    { id: 'table_c', kind: 'table', at: [4, 1, 5], size: [2, 1], facing: 'east' },
  ];

  for (const seed of [1, 17, 42, 99]) {
    const room = makeRoom(12, seed);
    for (const spec of specs) {
      // Dense candidate set: only requested anchor is blocked (equal distances before hashing).
      const denseOcc: OccupiedMap = new Map();
      addOccupied(denseOcc, packCellKey(spec.at[0], spec.at[2]), 0, 4);
      const { placement: expectedDense } = referenceFallbackPlacement(
        spec,
        spec.at[0],
        spec.at[2],
        room,
        denseOcc,
        empty,
        empty,
      );
      const { result: actualDense, sortCalls } = withSortCounter(() =>
        findCandidatePlacement(
          spec,
          spec.at[0],
          spec.at[2],
          room,
          testStructure(room, []),
          { clearance: denseOcc, bodies: new Map() },
          new Map(),
          empty,
          EMPTY_SPINE,
        ),
      );
      assert.equal(sortCalls, 0, 'single-prop fallback must not call Array.prototype.sort');
      assert.notDeepEqual(
        actualDense,
        [spec.at[0], spec.at[2]],
        `dense fallback nudges off blocked anchor seed=${seed} id=${spec.id}`,
      );
      assert.deepEqual(actualDense, expectedDense, `dense parity seed=${seed} id=${spec.id}`);

      // Sparse candidate set: block everything except a handful of scattered cells.
      const sparseOcc: OccupiedMap = new Map();
      const openKeys = new Set([
        packCellKey(2, 2),
        packCellKey(2, 3),
        packCellKey(10, 2),
        packCellKey(10, 3),
        packCellKey(2, 10),
        packCellKey(3, 10),
        packCellKey(10, 10),
        packCellKey(9, 10),
      ]);
      for (let z = 1; z <= 11; z += 1) {
        for (let x = 1; x <= 11; x += 1) {
          const k = packCellKey(x, z);
          if (!openKeys.has(k)) addOccupied(sparseOcc, k, 0, 4);
        }
      }
      const { placement: expectedSparse } = referenceFallbackPlacement(
        spec,
        spec.at[0],
        spec.at[2],
        room,
        sparseOcc,
        empty,
        empty,
      );
      const actualSparse = findCandidatePlacement(
        spec,
        spec.at[0],
        spec.at[2],
        room,
        testStructure(room, []),
        { clearance: sparseOcc, bodies: new Map() },
        new Map(),
        empty,
        EMPTY_SPINE,
      );
      assert.deepEqual(actualSparse, expectedSparse, `sparse parity seed=${seed} id=${spec.id}`);
    }
  }
};

const testExactMinimumScoreTie = (): void => {
  // With seed 55 and this id, the two salts have identical FNV-1a hashes.
  // Both anchors are 70 cells from the request and isolated by occupied cells.
  const first = [1110, 1018] as const;
  const second = [1016, 1064] as const;
  const room: InteriorRoomInput = {
    ...makeRoom(96, 55),
    bounds_from: [1015, 0, 1017],
    bounds_to: [1111, 5, 1065],
  };
  const spec: InteriorPropSpec = {
    id: 'chair_tie',
    kind: 'chair',
    at: [1063, 1, 1041],
    facing: 'north',
  };
  const [ax, , az] = spec.at;
  const bounds = resolveZoneRect(room, spec.zone_id);
  const occupied: OccupiedMap = new Map();
  const empty: ReadonlyOccupiedMap = new Map();
  const openKeys = new Set([packCellKey(...first), packCellKey(...second)]);
  for (let z = bounds.z0; z <= bounds.z1; z += 1) {
    for (let x = bounds.x0; x <= bounds.x1; x += 1) {
      const k = packCellKey(x, z);
      if (!openKeys.has(k)) addOccupied(occupied, k, 0, 4);
    }
  }

  const { candidates } = referenceFallbackPlacement(spec, ax, az, room, occupied, empty, empty);
  assert.deepEqual(
    candidates.map(([, x, z]) => [x, z]),
    [first, second],
    'the two tied anchors are the only legal candidates in reference scan order',
  );
  assert.equal(candidates[0]![0], candidates[1]![0], 'minimum scores tie exactly including hash');
  const actual = findCandidatePlacement(
    spec,
    ax,
    az,
    room,
    testStructure(room, []),
    { clearance: occupied, bodies: new Map() },
    new Map(),
    empty,
    EMPTY_SPINE,
  );
  assert.deepEqual(actual, first, 'exact ties keep the first z-major/x-minor candidate');
};

const testLinearOperationScaling = (): void => {
  const dims = [12, 24, 48, 96] as const;
  const ratios: number[] = [];

  for (const dim of dims) {
    const room = makeRoom(dim, 13);
    const mid = Math.floor(dim / 2);
    const spec: InteriorPropSpec = {
      id: 'chair_scale',
      kind: 'chair',
      at: [mid, 1, mid],
      facing: 'north',
    };
    const occupied = new CountingMap<number, { y0: number; y1: number }[]>();
    const stairCells = new CountingMap<number, { y0: number; y1: number }[]>();
    const empty: ReadonlyOccupiedMap = new Map();
    addOccupied(occupied, packCellKey(mid, mid), 0, 4);
    occupied.gets = 0;

    const { result, sortCalls } = withSortCounter(() =>
      findCandidatePlacement(
        spec,
        mid,
        mid,
        room,
        testStructure(room, []),
        { clearance: occupied, bodies: new Map() },
        new Map(),
        stairCells,
        EMPTY_SPINE,
      ),
    );
    const anchors = (dim - 1) * (dim - 1);
    assert.equal(sortCalls, 0, `no sort for dim=${dim}`);
    assert.notDeepEqual(result, [mid, mid], `nudged off blocked center for dim=${dim}`);
    assert.equal(stairCells.gets, anchors + 1, `exact linear anchor visits for dim=${dim}`);
    ratios.push(occupied.gets / anchors);
  }

  for (const ratio of ratios) {
    assert.ok(ratio <= 3, `expected O(1) occupied lookups per anchor, got ${ratio}`);
  }
  const drift = Math.max(...ratios) / Math.min(...ratios);
  assert.ok(drift < 1.15, `expected linear scaling across room sizes, got ratio drift ${drift}`);
};

const testGroupDeltaSharedMinSelection = (): void => {
  const room = makeRoom(10, 5);
  const memberA: InteriorPropSpec = {
    id: 'g_a',
    kind: 'chair',
    group_id: 'grp1',
    at: [7, 1, 5],
    facing: 'north',
  };
  const memberB: InteriorPropSpec = {
    id: 'g_b',
    kind: 'chair',
    group_id: 'grp1',
    at: [8, 1, 5],
    size: [2, 1],
    facing: 'north',
  };
  const ordered = [memberA, memberB];
  const occupied: OccupiedMap = new Map();
  const empty: ReadonlyOccupiedMap = new Map();
  addOccupied(occupied, packCellKey(7, 5), 0, 4);

  const cache = new Map<string, readonly [number, number]>();
  const { result: delta, sortCalls } = withSortCounter(() =>
    resolveGroupDeltaForSpec(
      memberA,
      ordered,
      cache,
      room,
      testStructure(room, []),
      { clearance: occupied, bodies: new Map() },
      new Map(),
      empty,
      EMPTY_SPINE,
    ),
  );
  assert.equal(sortCalls, 0, 'group delta search must not call Array.prototype.sort');
  // Zero shift is blocked. A left shift overlaps the blocker with memberB; a
  // right shift puts memberB outside the bounds. Both vertical unit shifts
  // have zero penalties, and seed 5 gives [0, 1] the lower hash; farther
  // shifts cost at least 2 before penalties.
  const expected = [0, 1] as const;
  assert.deepEqual(delta, expected, 'group delta matches the original optimal legal shift');
  assert.deepEqual(cache.get('grp1'), expected, 'the optimal delta is cached');
};

testFastPathAndNoCandidate();
testDenseAndSparseParityWithReferenceSort();
testExactMinimumScoreTie();
testLinearOperationScaling();
testGroupDeltaSharedMinSelection();

console.log('ashfox interior placement streaming argmin tests ok');
