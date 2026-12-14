import { compileTestModels } from '../support/propbundle';
import { socketModel } from '../support/facing';
import { boxProfile } from '../support/interior';
import { testStructureCatalog } from '../support/look';
import assert from 'node:assert/strict';
import { compileStructureUnits, parseStructureSource, StructureInputError } from '../../src/index';
import { solveInteriorLayout } from '../../src/compiler/structure/interior/solver';
import type { CirculationSpine } from '../../src/compiler/structure/interior/circulation';
import type {
  InteriorPropSpec,
  InteriorRoomInput,
} from '../../src/compiler/structure/interior/contract';
import { hashSeed01 } from '../../src/compiler/structure/interior/propsGeo';
import { type PlacementSearch } from '../../src/compiler/structure/interior/solverPlace';
import { planPropPlacements } from '../../src/compiler/structure/interior/groupPlacement';
import { findCandidatePlacement } from '../../src/compiler/structure/interior/solverPlace';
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

const makeSearch = (
  room: InteriorRoomInput,
  clearance: OccupiedMap = new Map(),
  stairClear: ReadonlyOccupiedMap = new Map(),
): PlacementSearch => ({
  room,
  structure: { ...testStructure(room, []), stairClear },
  occupied: { clearance, bodies: new Map() },
  reservedFront: new Map(),
  spine: EMPTY_SPINE,
});

const findXZ = (spec: InteriorPropSpec, search: PlacementSearch) => {
  const placement = findCandidatePlacement(spec, search);
  if (placement.kind === 'unplaceable') return undefined;
  return [placement.value.at[0], placement.value.at[2]];
};

class CountingMap<K, V> extends Map<K, V> {
  gets = 0;

  override get(key: K): V | undefined {
    this.gets += 1;
    return super.get(key);
  }
}

const referenceFallbackPlacement = (
  spec: InteriorPropSpec,
  room: InteriorRoomInput,
  occupied: OccupiedMap,
  stairCells: ReadonlyOccupiedMap,
): {
  readonly placement: readonly [number, number] | undefined;
  readonly candidates: readonly [number, number, number][];
} => {
  const bounds = resolveZoneRect(room, spec.zone_id);
  const span = propSpanY(spec);
  const [sx, sz] = [Math.round(spec.at[0]), Math.round(spec.at[2])];
  const candidates: [number, number, number][] = [];
  for (let z = bounds.z0; z <= bounds.z1; z += 1) {
    for (let x = bounds.x0; x <= bounds.x1; x += 1) {
      if (!propFitsBounds(spec, x, z, bounds)) continue;
      const coords = propFootprintCoords(spec, x, z, bounds);
      const blocked = coords.some(([cx, cz]) => {
        const k = packCellKey(cx, cz);
        return isCellBlockedAt(stairCells, k, span) || isCellBlockedAt(occupied, k, span);
      });
      if (blocked) continue;
      // The profile fixture faces south and has one front approach.
      if (spec.profile?.access.length)
        assert.deepEqual([spec.facing, spec.profile.access], ['south', ['north']]);
      const hasOpen = (spec.profile?.access.length ? [[0, 1] as const] : DIRS_4).some(
        ([dx, dz]) => {
          const [nx, nz] = [x + dx, z + dz];
          if (nx < bounds.x0 || nx > bounds.x1 || nz < bounds.z0 || nz > bounds.z1) return false;
          return !isCellBlockedAt(occupied, packCellKey(nx, nz), span);
        },
      );
      const pen = spec.profile?.access.length ? (hasOpen ? 0 : 120) : hasOpen ? 0 : 25;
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
    placement: candidates.length > 0 ? [candidates[0]![1], candidates[0]![2]] : undefined,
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
    ...socketModel('std.sit', 1, 1),
    at: [5, 1, 5],
    facing: 'north',
  };
  const occupied: OccupiedMap = new Map();
  const empty: ReadonlyOccupiedMap = new Map();

  const fast = findXZ(spec, makeSearch(room, occupied, empty));
  assert.deepEqual(fast, [5, 5], 'unblocked anchor with zero critical penalty takes fast path');

  for (let z = 1; z <= 9; z += 1) {
    for (let x = 1; x <= 9; x += 1) addOccupied(occupied, packCellKey(x, z), 0, 4);
  }
  const fallback = findXZ(spec, makeSearch(room, occupied, empty));
  assert.equal(fallback, undefined, 'fully blocked room has no placement');
};

const testDenseAndSparseParityWithReferenceSort = (): void => {
  const empty: ReadonlyOccupiedMap = new Map();
  const specs: readonly InteriorPropSpec[] = [
    { id: 'chair_a', ...socketModel('std.sit', 1, 1), at: [6, 1, 6], facing: 'north' },
    {
      id: 'shelf_b',
      asset_alias: 'unit',
      material: 'wood' as const,
      profile: { ...boxProfile(1, 1.5), access: ['north'] as const },
      size: [1, 1],
      at: [6, 1, 6],
      facing: 'south',
    },
    {
      id: 'table_c',
      ...socketModel('std.station', 2, 1),
      at: [4, 1, 5],
      size: [2, 1],
      facing: 'east',
    },
  ];

  for (const seed of [1, 17, 42, 99]) {
    const room = makeRoom(12, seed);
    for (const spec of specs) {
      // Dense candidate set: only requested anchor is blocked (equal distances before hashing).
      const denseOcc: OccupiedMap = new Map();
      addOccupied(denseOcc, packCellKey(spec.at[0], spec.at[2]), 0, 4);
      const { placement: expectedDense } = referenceFallbackPlacement(spec, room, denseOcc, empty);
      const { result: actualDense, sortCalls } = withSortCounter(() =>
        findXZ(spec, makeSearch(room, denseOcc, empty)),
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
        room,
        sparseOcc,
        empty,
      );
      const actualSparse = findXZ(spec, makeSearch(room, sparseOcc, empty));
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
    ...socketModel('std.sit', 1, 1),
    at: [1063, 1, 1041],
    facing: 'north',
  };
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

  const { candidates } = referenceFallbackPlacement(spec, room, occupied, empty);
  assert.deepEqual(
    candidates.map(([, x, z]) => [x, z]),
    [first, second],
    'the two tied anchors are the only legal candidates in reference scan order',
  );
  assert.equal(candidates[0]![0], candidates[1]![0], 'minimum scores tie exactly including hash');
  const actual = findXZ(spec, makeSearch(room, occupied, empty));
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
      ...socketModel('std.sit', 1, 1),
      at: [mid, 1, mid],
      facing: 'north',
    };
    const occupied = new CountingMap<number, { y0: number; y1: number }[]>();
    const stairCells = new CountingMap<number, { y0: number; y1: number }[]>();
    addOccupied(occupied, packCellKey(mid, mid), 0, 4);
    occupied.gets = 0;

    const { result, sortCalls } = withSortCounter(() =>
      findXZ(spec, makeSearch(room, occupied, stairCells)),
    );
    const anchors = (dim - 1) * (dim - 1);
    assert.equal(sortCalls, 0, `no sort for dim=${dim}`);
    assert.notDeepEqual(result, [mid, mid], `nudged off blocked center for dim=${dim}`);
    assert.equal(stairCells.gets, anchors, `exact linear anchor visits for dim=${dim}`);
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
    ...socketModel('std.sit', 1, 1),
    group_id: 'grp1',
    at: [7, 1, 5],
    facing: 'north',
  };
  const memberB: InteriorPropSpec = {
    id: 'g_b',
    ...socketModel('std.sit', 2, 1),
    group_id: 'grp1',
    at: [8, 1, 5],
    size: [2, 1],
    facing: 'north',
  };
  const occupied: OccupiedMap = new Map();
  addOccupied(occupied, packCellKey(7, 5), 0, 4);

  const props = [memberA, memberB];
  const structure = { ...testStructure(room, []), solids: occupied };
  const { result, sortCalls } = withSortCounter(() => planPropPlacements(props, room, structure));
  assert.equal(sortCalls, 0, 'group placement search must not sort candidates');
  assert.equal(result.kind, 'placed');
  assert.deepEqual(
    props.map((spec) => result.specs.get(spec)?.at),
    [
      [7, 1, 6],
      [8, 1, 6],
    ],
  );
  assert.equal(occupied.size, 1, 'placement leaves structural occupancy intact');
};

const testGroupFailureLeavesReservationsUntouched = (): void => {
  const room = makeRoom(2, 2);
  const first: InteriorPropSpec = {
    id: 'left_chair',
    ...socketModel('std.sit', 1, 1),
    at: [1, 1, 1],
    facing: 'north',
    group_id: 'pair',
  };
  const second = { ...first, id: 'right_chair' };
  const props = [first, second];
  const structure = testStructure(room, []);
  const solids = [...structure.solids];
  const original = planPropPlacements([first], room, structure);
  assert.equal(original.kind, 'placed');
  assert.deepEqual(planPropPlacements(props, room, structure), {
    kind: 'unplaceable',
    prop: second,
    group: props,
  });
  assert.deepEqual([...structure.solids], solids);
  assert.deepEqual(planPropPlacements([first], room, structure), original);
  assert.throws(
    () => solveInteriorLayout(testStructureCatalog, { ...room, props }, structure, []),
    (error: unknown) =>
      error instanceof StructureInputError &&
      error.detail.code === 'structure.interior-prop-unplaced' &&
      error.message.includes('prop right_chair in group pair (left_chair, right_chair)'),
  );

  const wider = makeRoom(3, 2);
  const widerStructure = testStructure(wider, []);
  const separate = [first, { ...second, at: [2, 1, 1] } satisfies InteriorPropSpec];
  assert.equal(planPropPlacements(separate, wider, widerStructure).kind, 'placed');
  assert.deepEqual(planPropPlacements(props, wider, widerStructure), {
    kind: 'unplaceable',
    prop: second,
    group: props,
  });
  const apart = [{ ...first, at: [4, 1, 1] } satisfies InteriorPropSpec, second];
  for (const prop of apart) {
    assert.equal(findCandidatePlacement(prop, makeSearch(wider)).kind, 'placed');
  }
  assert.deepEqual(planPropPlacements(apart, wider, widerStructure), {
    kind: 'unplaceable',
    prop: apart[0],
    group: apart,
  });
};

const testDoorwayAndStairClearance = (): void => {
  const room: InteriorRoomInput = {
    ...makeRoom(3, 5),
    openings: [{ id: 'entry', kind: 'door', wall: 'south', from: [1, 1, 3], to: [1, 2, 3] }],
  };
  const spec: InteriorPropSpec = {
    id: 'chair',
    ...socketModel('std.sit', 1, 1),
    at: [1, 1, 2],
    facing: 'north',
  };
  const occupied: OccupiedMap = new Map();
  const stairClear: OccupiedMap = new Map();
  for (const cell of [packCellKey(1, 1), packCellKey(2, 1), packCellKey(2, 2)])
    addOccupied(occupied, cell, 1, 3);
  const search = makeSearch(room, occupied, stairClear);
  const cell = packCellKey(1, 2);
  assert.ok(isCellBlockedAt(search.structure.doorClear, cell, propSpanY(spec)));
  assert.deepEqual(findCandidatePlacement(spec, search), { kind: 'unplaceable' });

  const lowMount: InteriorPropSpec = {
    ...spec,

    asset_alias: 'unit',
    material: 'wood' as const,
    profile: { ...boxProfile(1, 0.125), access: [] as const },
    facing: 'east',
    mount_on: 'wall',
  };
  const lowBody = { y0: 1, y1: 1.125 };
  const lowStructure = { ...search.structure, propBodySpan: () => lowBody };
  assert.ok(isCellBlockedAt(lowStructure.doorClear, cell, lowBody));
  const lowSearch = {
    ...search,
    structure: lowStructure,
    occupied: { clearance: occupied, bodies: occupied },
  };
  assert.deepEqual(findXZ(lowMount, lowSearch), [1, 2]);

  const withoutDoor = { ...search, structure: { ...search.structure, doorClear: new Map() } };
  addOccupied(stairClear, cell, 2.5, 3);
  assert.deepEqual(
    findXZ(spec, withoutDoor),
    [1, 2],
    'touching the reserved height boundary is legal',
  );
  addOccupied(stairClear, cell, 1, 2);
  assert.deepEqual(findCandidatePlacement(spec, withoutDoor), { kind: 'unplaceable' });
};

const testGroupedImplicitWallFacing = (): void => {
  const room: InteriorRoomInput = { ...makeRoom(4, 2), bounds_to: [2, 5, 4] };
  const mount: InteriorPropSpec = {
    id: 'mount',
    asset_alias: 'unit',
    material: 'wood' as const,
    profile: { ...boxProfile(2, 1.5), access: [] as const },
    mount_on: 'wall',
    group_id: 'wall_pair',
    at: [1, 2, 1],
    size: [2, 1],
    facing: 'north',
    facing_explicit: false,
  };
  const chair: InteriorPropSpec = {
    id: 'seat',
    ...socketModel('std.sit', 1, 1),
    group_id: 'wall_pair',
    at: [1, 1, 3],
    facing: 'north',
  };
  const result = planPropPlacements([mount, chair], room, testStructure(room, []));
  assert.equal(result.kind, 'placed');
  assert.equal(result.specs.get(mount)?.facing, 'east');
  assert.deepEqual(result.specs.get(mount)?.at, mount.at);
  assert.deepEqual(result.specs.get(chair)?.at, chair.at);
};

const testSourcePlacementDiagnostics = (): void => {
  const file = 'furnished.ashfox';
  const rootFile = 'placement.ashfox';
  const root = parseStructureSource(
    `ashfox 1 structure placement {
      import "./furnished.ashfox" as furnished;
      size = (7b, 7b, 7b);
      place furnished.wing { at = (0b, 0b, 0b); }
    }`,
    rootFile,
  );
  const model = compileTestModels(['wall_lantern']).get('wall_lantern')!.model;
  const compile = (props: string, depth = 2) => {
    const source = `ashfox 1 module furnished {
      import "./fixture.ashfox" as fixture;
      ${props.includes('asset=seat') ? 'import "./seat.ashfox" as seat;' : ''}
      palette { oak = "minecraft:oak_planks"; }
      export prefab wing {
        floor g {
          y = 0b; height = 5b;
          room hall {
            from = (1b, 1b); size = (4b, 4b); kind = hall; floor = oak; wall = oak; ceiling = oak;
            interior { ${props} }
          }
        }
      }
    }`;
    return compileStructureUnits(
      {
        ...testStructureCatalog,
        profiles: new Map([
          [file + '#fixture', boxProfile(2, 1, depth)],
          [file + '#seat', boxProfile()],
        ]),
      },
      rootFile,
      new Map([
        [rootFile, root],
        [file, parseStructureSource(source, file)],
      ]),
      { [file + '#fixture']: model, [file + '#seat']: model },
      (_, spec) => spec.replace(/^\.\//, ''),
    );
  };
  const exactFit = 'place fill { asset=fixture; facing=east; }';
  const built = compile(exactFit);
  assert.ok(built.grid.interiors?.[0]?.custom_mounts.some((m) => m.id === 'fill'));
  for (const [props, depth, rejected] of [
    ['place oversized { asset=fixture; facing=east; }', 3, 'oversized'],
    [`${exactFit} place crowded { asset=seat; }`, 2, 'crowded'],
  ] as const) {
    assert.throws(
      () => compile(props, depth),
      (error: unknown) =>
        error instanceof StructureInputError &&
        error.detail.file === file &&
        error.detail.code === 'structure.interior-prop-unplaced' &&
        error.message.includes(`Room hall prop ${rejected} has no free supported placement`),
    );
  }
};

testFastPathAndNoCandidate();
testDenseAndSparseParityWithReferenceSort();
testExactMinimumScoreTie();
testLinearOperationScaling();
testGroupDeltaSharedMinSelection();
testGroupFailureLeavesReservationsUntouched();
testDoorwayAndStairClearance();
testGroupedImplicitWallFacing();
testSourcePlacementDiagnostics();

console.log('ashfox interior placement streaming argmin tests ok');
