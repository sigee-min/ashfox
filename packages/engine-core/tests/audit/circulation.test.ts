import assert from 'node:assert/strict';
import { analyzeCirculation } from '../../src/audit/structure/circulation';
import { analyzeEnclosure } from '../../src/audit/structure/enclosure';
import { buildPaletteMeta } from '../../src/audit/structure/paletteMeta';
import { buildPlayableStructureMeta } from '../../src/compiler/structure/meta/playableMeta';
import type { StructureGrid } from '../../src/index';
import { publishReadonly } from '../../src/readonlyBuffer';
import { cell } from '../support/blocks';
import { testSurfaceCatalog } from '../support/look';
import { evaluateFixtureQuality, makeStructureGrid } from './harness';

type Room = StructureGrid['rooms'][number];
type Floor = StructureGrid['floors'][number];
type Opening = StructureGrid['openings'][number];

const DOOR_STATES = [
  'minecraft:air',
  'minecraft:stone',
  'minecraft:oak_door[facing=north,half=lower,hinge=left,open=false]',
  'minecraft:oak_door[facing=north,half=upper,hinge=left,open=false]',
  'minecraft:oak_door',
  'minecraft:ladder[facing=south]',
] as const;

interface RoomFixture {
  readonly room: Room;
  readonly clearance: number;
  readonly entry: boolean;
}

const room = (
  name: string,
  from: Room['from'],
  to: Room['to'],
  clearance: number,
  entry = false,
  kind = 'living',
): RoomFixture => ({
  room: {
    name,
    from,
    to,
    kind,
    enclosed: kind !== 'courtyard',
    acousticSpace: kind === 'courtyard' ? 'outdoor' : 'timber_room',
  },
  clearance,
  entry,
});

const floor = (name: string, y: number): Floor => ({ name, y, height: 4 });

const makeGrid = (rooms: readonly RoomFixture[], floors: readonly Floor[]): StructureGrid => {
  const size = [16, 15, 10] as const;
  const [w, h, d] = size;
  const voxels = new Int32Array(w * h * d).fill(-1);
  const set = (x: number, y: number, z: number, state: number) => {
    voxels[(y * d + z) * w + x] = state;
  };
  for (const { room: r, clearance, entry } of rooms) {
    const [x0, y0, z0] = r.from;
    const [x1, y1, z1] = r.to;
    for (let y = y0; y <= (r.enclosed ? y1 : y0); y += 1) {
      for (let z = z0; z <= z1; z += 1) {
        for (let x = x0; x <= x1; x += 1) {
          const wall = x === x0 || x === x1 || z === z0 || z === z1;
          set(x, y, z, Number(wall || y === y0 || y > y0 + clearance));
        }
      }
    }
    if (entry) {
      set(x0 + 1, y0 + 1, z0, 2);
      set(x0 + 1, y0 + 2, z0, 3);
    }
  }
  return {
    ...makeStructureGrid(size, {
      id: 'circulation_fixture',
      floors,
      rooms: rooms.map((fixture) => fixture.room),
      semanticStats: {
        roomCount: rooms.length,
        facadeCount: 0,
        stairCount: 0,
        weatheringCount: 0,
        rawSetCount: 0,
      },
    }).grid,
    states: [...DOOR_STATES].slice(0, 4).map(cell),
    voxels: publishReadonly(voxels),
  };
};

const circulation = (grid: StructureGrid) => {
  const palette = buildPaletteMeta(grid.states);
  return analyzeCirculation(grid, palette, analyzeEnclosure(grid, palette).interiorMask);
};

const circulationGate = (grid: StructureGrid, expectedLightSources: number) => {
  const report = evaluateFixtureQuality(grid);
  assert.equal(report.metrics.lightSources, expectedLightSources);
  return report.hardGates.find((gate) => gate.id === 'playable_circulation');
};

const hall = room('hall', [1, 0, 1], [6, 4, 5], 3, true);

const testMixedReachability = (): void => {
  const blockedSideRoom = room('low_side_room', [8, 0, 1], [12, 4, 5], 1);
  const blockedUpper = room('low_upper_room', [8, 4, 1], [12, 8, 5], 1);
  const courtyard = room('upper_court', [1, 4, 1], [6, 8, 5], 3, false, 'courtyard');
  const grid = makeGrid(
    [hall, blockedSideRoom, courtyard, blockedUpper],
    [floor('ground', 0), floor('upper', 4)],
  );
  const result = circulation(grid);
  assert.equal(result.walkableCells, 12);
  assert.equal(result.reachableCells, 12);
  assert.equal(result.walkableReachRatio, 1);
  assert.deepEqual(result.unreachableRooms, ['low_side_room', 'low_upper_room']);
  assert.deepEqual(result.unreachableFloors, ['upper']);
  const gate = circulationGate(grid, 0);
  assert.equal(gate?.passed, false);
  assert.deepEqual(gate?.targets, ['low_side_room', 'low_upper_room', 'upper']);

  // Replace one solid ceiling block with an emissive block without changing walkability.
  const [w, , d] = grid.size;
  const voxels = Int32Array.from(grid.voxels);
  voxels[(4 * d + 2) * w + 2] = grid.states.length;
  const litGrid = {
    ...grid,
    states: [...grid.states, cell('glowstone')],
    voxels: publishReadonly(voxels),
  };
  assert.deepEqual(circulationGate(litGrid, 1), gate);
};

const testExemptAndRoomlessFloors = (): void => {
  const court = room('garden', [1, 4, 1], [6, 8, 5], 3, false, 'courtyard');
  const floors = [floor('ground', 0), floor('outdoor_deck', 4)];
  const exemptGrid = makeGrid([hall, court], floors);
  const exempt = circulation(exemptGrid);
  assert.equal(exempt.walkableCells, 12);
  assert.deepEqual(exempt.unreachableRooms, []);
  assert.deepEqual(exempt.unreachableFloors, []);
  assert.equal(circulationGate(exemptGrid, 0)?.passed, true);

  const roomless = makeGrid([hall, court], [...floors, floor('empty_level', 8)]);
  assert.deepEqual(circulation(roomless).unreachableFloors, ['empty_level']);
  assert.deepEqual(circulationGate(roomless, 0)?.targets, ['empty_level']);
};

const testStandCellBoundary = (): void => {
  const cases = [
    { clearance: 1, entry: false, walkable: 0, reached: 0 },
    { clearance: 2, entry: false, walkable: 1, reached: 0 },
    { clearance: 2, entry: true, walkable: 1, reached: 1 },
  ];
  for (const { clearance, entry, walkable, reached } of cases) {
    const grid = makeGrid(
      [room('tiny', [1, 0, 1], [3, 4, 3], clearance, entry)],
      [floor('ground', 0)],
    );
    const result = circulation(grid);
    assert.equal(result.walkableCells, walkable);
    assert.equal(result.reachableCells, reached);
    assert.deepEqual(result.unreachableRooms, reached ? [] : ['tiny']);
    assert.deepEqual(result.unreachableFloors, reached ? [] : ['ground']);
  }
};

const EXTRA_STATES = [
  'minecraft:stone_brick_stairs[facing=west,half=bottom,shape=straight]',
  'minecraft:ladder[facing=south]',
] as const;

const withGridEdits = (
  base: StructureGrid,
  edits: readonly (readonly [number, number, number, number])[],
  overrides: Partial<StructureGrid> = {},
): StructureGrid => {
  const [w, _h, d] = base.size;
  const voxels = Int32Array.from(base.voxels);
  for (const [x, y, z, state] of edits) voxels[(y * d + z) * w + x] = state;
  return {
    ...base,
    states: [...base.states, ...EXTRA_STATES.map(cell)],
    voxels: publishReadonly(voxels),
    ...overrides,
  };
};

const makeTwoStoreyWithBalcony = (withBalcony = true): StructureGrid => {
  const upperHall = room('upper_hall', [1, 4, 1], [6, 8, 5], 3, true);
  const base = makeGrid([hall, upperHall], [floor('ground', 0), floor('upper', 4)]);
  const edits: [number, number, number, number][] = [];
  if (withBalcony) {
    for (let x = 1; x <= 6; x += 1) edits.push([x, 4, 0, 1]);
  }
  const stairs = withBalcony
    ? [
        {
          id: 'balcony_stair',
          style: 'straight' as const,
          facing: 'west' as const,
          exitFacing: 'west' as const,
          yFrom: 5,
          yTo: 6,
          stepCells: [],
          entryCells: [[2, 5, 0] as const],
          exitCells: [],
        },
      ]
    : [];
  return withGridEdits(base, edits, {
    openings: [{ kind: 'door', room: 'hall', wall: 'north', from: [2, 1, 1], to: [2, 2, 1] }],
    stairs,
  });
};

const testDisconnectedElevatedPlatform = (): void => {
  const withBalcony = makeTwoStoreyWithBalcony(true);
  const res = circulation(withBalcony);
  assert.equal(res.walkableCells, 24);
  assert.equal(res.reachableCells, 12);
  assert.equal(res.accessibleDoorways, 1);
  assert.deepEqual(res.accessibleDoorwayIds, ['door(2,1,1)']);
  assert.deepEqual(res.unreachableRooms, ['upper_hall']);
  assert.deepEqual(res.unreachableFloors, ['upper']);
  assert.deepEqual(res.doorToStairDisconnected, ['balcony_stair']);
  assert.equal(circulationGate(withBalcony, 0)?.passed, false);

  // An upper exterior door opening directly to empty air must not self-seed either.
  const noBalcony = makeTwoStoreyWithBalcony(false);
  const bareRes = circulation(noBalcony);
  assert.equal(bareRes.reachableCells, 12);
  assert.equal(bareRes.accessibleDoorways, 1);
  assert.deepEqual(bareRes.unreachableRooms, ['upper_hall']);
  assert.deepEqual(bareRes.unreachableFloors, ['upper']);
  assert.equal(circulationGate(noBalcony, 0)?.passed, false);
};

const testOutdoorStepsBoundary = (): void => {
  const base = makeTwoStoreyWithBalcony(true);
  const fullSteps: [number, number, number, number][] = [
    [10, 0, 0, 4],
    [9, 1, 0, 4],
    [8, 2, 0, 4],
    [7, 3, 0, 4],
  ];
  const connected = withGridEdits(base, fullSteps);
  const ok = circulation(connected);
  assert.equal(ok.walkableCells, 24);
  assert.equal(ok.reachableCells, 24);
  assert.equal(ok.accessibleDoorways, 2);
  assert.deepEqual(ok.accessibleDoorwayIds, ['door(2,1,1)', 'door(2,5,1)']);
  assert.deepEqual(ok.unreachableRooms, []);
  assert.deepEqual(ok.unreachableFloors, []);
  assert.deepEqual(ok.doorToStairDisconnected, []);
  assert.equal(circulationGate(connected, 0)?.passed, true);

  // Removing the ground-level bottom step leaves a 2-block sheer drop from ground.
  const broken = withGridEdits(base, fullSteps.slice(1));
  const fail = circulation(broken);
  assert.equal(fail.reachableCells, 12);
  assert.deepEqual(fail.unreachableRooms, ['upper_hall']);
  assert.deepEqual(fail.unreachableFloors, ['upper']);
  assert.deepEqual(fail.doorToStairDisconnected, ['balcony_stair']);
};

const testInteriorRouteReachesElevatedPlatform = (): void => {
  const base = makeTwoStoreyWithBalcony(true);
  const ladderEdits: [number, number, number, number][] = [
    [4, 1, 3, 5],
    [4, 2, 3, 5],
    [4, 3, 3, 5],
    [4, 4, 3, 5],
    [4, 5, 3, 5],
  ];
  const connected = withGridEdits(base, ladderEdits);
  const res = circulation(connected);
  assert.deepEqual(res.unreachableRooms, []);
  assert.deepEqual(res.unreachableFloors, []);
  assert.deepEqual(res.doorToStairDisconnected, []);
  assert.equal(circulationGate(connected, 0)?.passed, true);
};

const testDeclaredEntrySocketValidation = (): void => {
  const base = makeTwoStoreyWithBalcony(true);
  const invalidSockets = {
    ...base,
    sockets: [
      { id: 'oob', schema: 'std.entry', position: [2, 99, 0] as const, normal: 'north' as const },
      { id: 'air', schema: 'std.entry', position: [2, 6, 0] as const, normal: 'north' as const },
      { id: 'solid', schema: 'std.entry', position: [2, 4, 0] as const, normal: 'north' as const },
      { id: 'road', schema: 'std.road', position: [2, 5, 0] as const, normal: 'north' as const },
    ],
  };
  const rejected = circulation(invalidSockets);
  assert.equal(rejected.reachableCells, 12);
  assert.deepEqual(rejected.unreachableRooms, ['upper_hall']);
  assert.deepEqual(rejected.doorToStairDisconnected, ['balcony_stair']);

  const validSocket = {
    ...base,
    sockets: [
      {
        id: 'balcony_entry',
        schema: 'std.entry',
        position: [2, 5, 0] as const,
        normal: 'north' as const,
      },
    ],
  };
  const accepted = circulation(validSocket);
  assert.equal(accepted.reachableCells, 24);
  assert.deepEqual(accepted.unreachableRooms, []);
  assert.deepEqual(accepted.unreachableFloors, []);
  assert.deepEqual(accepted.doorToStairDisconnected, []);
  assert.equal(circulationGate(validSocket, 0)?.passed, true);
};

const testSubterraneanAndWalledCourtyard = (): void => {
  const cellar = room('cellar', [1, 0, 1], [6, 4, 5], 3, true);
  const groundHall = room('ground_hall', [1, 4, 1], [6, 8, 5], 3, true);
  const subBase = {
    ...makeGrid([cellar, groundHall], [floor('basement', 0), floor('ground', 4)]),
    originY: -4,
  };
  const subRes = circulation(subBase);
  assert.equal(subRes.reachableCells, 12);
  assert.deepEqual(subRes.unreachableRooms, ['cellar']);
  assert.deepEqual(subRes.unreachableFloors, ['basement']);

  const subWithEntry = {
    ...subBase,
    sockets: [
      {
        id: 'cellar_entry',
        schema: 'std.entry',
        position: [2, 1, 1] as const,
        normal: 'north' as const,
      },
    ],
  };
  const subOk = circulation(subWithEntry);
  assert.equal(subOk.reachableCells, 24);
  assert.deepEqual(subOk.unreachableRooms, []);
  assert.deepEqual(subOk.unreachableFloors, []);

  // A room whose door opens only into a completely walled-off courtyard is unreachable.
  const inner = room('inner', [4, 0, 3], [8, 4, 7], 3, true);
  const walledBase = makeGrid([inner], [floor('ground', 0)]);
  const wallEdits: [number, number, number, number][] = [];
  for (let y = 0; y <= 3; y += 1) {
    for (let x = 2; x <= 10; x += 1) {
      wallEdits.push([x, y, 1, 1], [x, y, 9, 1]);
    }
    for (let z = 1; z <= 9; z += 1) {
      wallEdits.push([2, y, z, 1], [10, y, z, 1]);
    }
  }
  const walled = withGridEdits(walledBase, wallEdits);
  const walledRes = circulation(walled);
  assert.equal(walledRes.reachableCells, 0);
  assert.deepEqual(walledRes.unreachableRooms, ['inner']);
  assert.deepEqual(walledRes.unreachableFloors, ['ground']);
};

const testCourtyardWallCrossReturnToGround = (): void => {
  const inner = room('inner', [4, 0, 4], [8, 4, 7], 3, true);
  const base = makeGrid([inner], [floor('ground', 0)]);
  const wallEdits: [number, number, number, number][] = [];
  for (let y = 0; y <= 1; y += 1) {
    for (let x = 2; x <= 10; x += 1) {
      wallEdits.push([x, y, 1, 1], [x, y, 9, 1]);
    }
    for (let z = 1; z <= 9; z += 1) {
      wallEdits.push([2, y, z, 1], [10, y, z, 1]);
    }
  }
  const outerStep: [number, number, number, number] = [5, 0, 0, 4];
  const innerStep: [number, number, number, number] = [5, 0, 2, 4];

  // Connected: crosses the 2-block wall via outer/inner steps, returns to open ground at z=3, then enters inner.
  const connected = withGridEdits(base, [...wallEdits, outerStep, innerStep]);
  const ok = circulation(connected);
  assert.equal(ok.walkableCells, 6);
  assert.equal(ok.reachableCells, 6);
  assert.deepEqual(ok.unreachableRooms, []);
  assert.deepEqual(ok.unreachableFloors, []);
  assert.equal(circulationGate(connected, 0)?.passed, true);

  // Broken: removing the inner step leaves a 2-block sheer drop from the wall top to open ground.
  const missingInnerStep = withGridEdits(base, [...wallEdits, outerStep]);
  const failDrop = circulation(missingInnerStep);
  assert.equal(failDrop.reachableCells, 0);
  assert.deepEqual(failDrop.unreachableRooms, ['inner']);
  assert.deepEqual(failDrop.unreachableFloors, ['ground']);
  assert.equal(circulationGate(missingInnerStep, 0)?.passed, false);

  // Broken: blocking y=2 drop clearance around the inner step prevents returning to open ground.
  const blockedClearance = withGridEdits(base, [
    ...wallEdits,
    outerStep,
    innerStep,
    [5, 2, 3, 1],
    [4, 2, 2, 1],
    [6, 2, 2, 1],
  ]);
  const failClearance = circulation(blockedClearance);
  assert.equal(failClearance.reachableCells, 0);
  assert.deepEqual(failClearance.unreachableRooms, ['inner']);
  assert.deepEqual(failClearance.unreachableFloors, ['ground']);
  assert.equal(circulationGate(blockedClearance, 0)?.passed, false);
};

const buildDoorGrid = (
  rooms: readonly Room[],
  floors: readonly Floor[],
  edits: readonly (readonly [number, number, number, number])[],
  overrides: Partial<StructureGrid> = {},
): StructureGrid => {
  const size = [14, 12, 12] as const;
  const [w, h, d] = size;
  const voxels = new Int32Array(w * h * d).fill(-1);
  const set = (x: number, y: number, z: number, state: number) => {
    voxels[(y * d + z) * w + x] = state;
  };
  for (const r of rooms) {
    const [x0, y0, z0] = r.from;
    const [x1, y1, z1] = r.to;
    for (let y = y0; y <= y1; y += 1)
      for (let z = z0; z <= z1; z += 1)
        for (let x = x0; x <= x1; x += 1) {
          const shell = x === x0 || x === x1 || z === z0 || z === z1 || y === y0 || y === y1;
          set(x, y, z, shell ? 1 : 0);
        }
  }
  for (const [x, y, z, state] of edits) set(x, y, z, state);
  return {
    ...makeStructureGrid(size, {
      id: 'circ_doors_fixture',
      floors,
      rooms,
      semanticStats: {
        roomCount: rooms.length,
        facadeCount: 0,
        stairCount: 0,
        weatheringCount: 0,
        rawSetCount: 0,
      },
      ...overrides,
    }).grid,
    states: [...DOOR_STATES].map(cell),
    voxels: publishReadonly(voxels),
  };
};

const courtyardWallEdits = (x0: number, x1: number, z0: number, z1: number, yMax: number) => {
  const edits: [number, number, number, number][] = [];
  for (let y = 0; y <= yMax; y += 1) {
    for (let x = x0; x <= x1; x += 1) edits.push([x, y, z0, 1], [x, y, z1, 1]);
    for (let z = z0; z <= z1; z += 1) edits.push([x0, y, z, 1], [x1, y, z, 1]);
  }
  return edits;
};

const testAccessibleDoorwayCounts = (): void => {
  const mkRoom = (name: string, from: Room['from'], to: Room['to']): Room => ({
    name,
    from,
    to,
    kind: 'living',
    enclosed: true,
    acousticSpace: 'timber_room',
  });
  const hall = mkRoom('hall', [3, 0, 3], [8, 4, 8]);
  const upper = mkRoom('upper', [3, 4, 3], [8, 8, 8]);
  const groundDecl: Opening = {
    kind: 'door',
    room: 'hall',
    wall: 'north',
    from: [5, 1, 3],
    to: [5, 2, 3],
  };
  const sideDecl: Opening = {
    kind: 'door',
    room: 'hall',
    wall: 'south',
    from: [5, 1, 8],
    to: [5, 2, 8],
  };
  const upperDecl: Opening = {
    kind: 'door',
    room: 'upper',
    wall: 'north',
    from: [5, 5, 3],
    to: [5, 6, 3],
  };

  // Walled over, blocked headroom, sealed perimeter, and mixed accessible/inaccessible doors.
  for (const [label, grid, decl, acc, ids] of [
    [
      'walled over',
      buildDoorGrid([hall], [floor('ground', 0)], [], { openings: [groundDecl, sideDecl] }),
      2,
      0,
      [],
    ],
    [
      'blocked headroom',
      buildDoorGrid([hall], [floor('ground', 0)], [[5, 1, 3, 2]], { openings: [groundDecl] }),
      1,
      0,
      [],
    ],
    [
      'sealed perimeter',
      buildDoorGrid(
        [hall],
        [floor('ground', 0)],
        [[5, 1, 3, 2], [5, 2, 3, 3], ...courtyardWallEdits(1, 10, 1, 10, 3)],
        { openings: [groundDecl] },
      ),
      1,
      0,
      [],
    ],
    [
      'mixed',
      buildDoorGrid(
        [hall, upper],
        [floor('ground', 0), floor('upper', 4)],
        [
          [5, 1, 3, 2],
          [5, 2, 3, 3],
          [5, 5, 3, 2],
          [5, 6, 3, 3],
        ],
        { openings: [groundDecl, sideDecl, upperDecl] },
      ),
      3,
      1,
      ['door(5,1,3)'],
    ],
  ] as const) {
    const res = circulation(grid);
    assert.equal(res.declaredDoorways, decl, label);
    assert.equal(res.accessibleDoorways, acc, label);
    assert.deepEqual(res.accessibleDoorwayIds, ids, label);
  }

  // Standard 2-block, tall 3-block, bare door states count once; orphan upper counts 0.
  const h2 = mkRoom('hall', [2, 0, 2], [7, 5, 7]);
  for (const [label, edits, acc, ids] of [
    [
      'standard',
      [
        [4, 1, 2, 2],
        [4, 2, 2, 3],
      ],
      1,
      ['door(4,1,2)'],
    ],
    [
      'tall',
      [
        [4, 1, 2, 2],
        [4, 2, 2, 3],
        [4, 3, 2, 3],
      ],
      1,
      ['door(4,1,2)'],
    ],
    [
      'bare',
      [
        [4, 1, 2, 4],
        [4, 2, 2, 4],
      ],
      1,
      ['door(4,1,2)'],
    ],
    [
      'orphan upper',
      [
        [4, 1, 2, 3],
        [4, 2, 2, 0],
      ],
      0,
      [],
    ],
  ] as const) {
    const res = circulation(buildDoorGrid([h2], [floor('ground', 0)], edits));
    assert.equal(res.accessibleDoorways, acc, label);
    assert.deepEqual(res.accessibleDoorwayIds, ids, label);
  }

  // Stacked doors across storeys + subterranean originY parity with playableMeta.
  const groundRoom = mkRoom('ground_hall', [2, 0, 2], [7, 4, 7]);
  const upperRoom = mkRoom('upper_hall', [2, 4, 2], [7, 8, 7]);
  const doors: [number, number, number, number][] = [
    [4, 1, 2, 2],
    [4, 2, 2, 3],
    [4, 5, 2, 2],
    [4, 6, 2, 3],
  ];
  const openings: Opening[] = [
    { kind: 'door', room: 'ground_hall', wall: 'north', from: [4, 1, 2], to: [4, 2, 2] },
    { kind: 'door', room: 'upper_hall', wall: 'north', from: [4, 5, 2], to: [4, 6, 2] },
  ];
  const discRes = circulation(
    buildDoorGrid([groundRoom, upperRoom], [floor('ground', 0), floor('upper', 4)], doors, {
      openings,
    }),
  );
  assert.equal(discRes.declaredDoorways, 2);
  assert.equal(discRes.accessibleDoorways, 1);
  assert.deepEqual(discRes.accessibleDoorwayIds, ['door(4,1,2)']);

  const ladder: [number, number, number, number][] = [1, 2, 3, 4, 5].map((y) => [5, y, 5, 5]);
  const connected = buildDoorGrid(
    [groundRoom, upperRoom],
    [floor('ground', 0), floor('upper', 4)],
    [...doors, ...ladder],
    { openings },
  );
  const connRes = circulation(connected);
  assert.equal(connRes.accessibleDoorways, 2);
  assert.deepEqual(connRes.accessibleDoorwayIds, ['door(4,1,2)', 'door(4,5,2)']);

  const subConnected = { ...connected, originY: -4 };
  const subRes = circulation(subConnected);
  const navEntries = buildPlayableStructureMeta(
    testSurfaceCatalog,
    subConnected,
    [],
  ).navigation.entryCells.map(([x, y, z]) => `door(${x},${y},${z})`);
  assert.deepEqual(subRes.accessibleDoorwayIds, ['door(4,-3,2)', 'door(4,1,2)']);
  assert.deepEqual(subRes.accessibleDoorwayIds, navEntries);

  // Scoring consumes measured doorways (not declared-only or sealed).
  const scoreHall = mkRoom('hall', [3, 0, 3], [9, 5, 9]);
  const doorDecl: Opening = {
    kind: 'door',
    room: 'hall',
    wall: 'north',
    from: [6, 1, 3],
    to: [6, 2, 3],
  };
  const metricOf = (rep: ReturnType<typeof evaluateFixtureQuality>, p: string, m: string) =>
    rep.pillars.find((x) => x.id === p)!.metrics.find((x) => x.id === m)!;
  const undRep = evaluateFixtureQuality(buildDoorGrid([scoreHall], [floor('ground', 0)], []));
  const decRep = evaluateFixtureQuality(
    buildDoorGrid([scoreHall], [floor('ground', 0)], [], { openings: [doorDecl] }),
  );
  assert.equal(decRep.metrics.accessibleDoorways, 0);
  assert.equal(undRep.metrics.accessibleDoorways, 0);
  for (const [p, m] of [
    ['architecture', 'arch.composition'],
    ['facade', 'facade.openings'],
    ['interior', 'interior.circulation'],
  ] as const) {
    assert.equal(metricOf(decRep, p, m).score, metricOf(undRep, p, m).score);
  }
  assert.ok(metricOf(decRep, 'facade', 'facade.openings').detail.endsWith(', 0 doorway(s)'));
  assert.ok(metricOf(decRep, 'interior', 'interior.circulation').detail.endsWith(', 0 doorway(s)'));

  const openRep = evaluateFixtureQuality(
    buildDoorGrid(
      [scoreHall],
      [floor('ground', 0)],
      [
        [6, 1, 3, 2],
        [6, 2, 3, 3],
      ],
      { openings: [doorDecl] },
    ),
  );
  const sealedRep = evaluateFixtureQuality(
    buildDoorGrid(
      [scoreHall],
      [floor('ground', 0)],
      [[6, 1, 3, 2], [6, 2, 3, 3], ...courtyardWallEdits(1, 11, 1, 11, 4)],
      { openings: [doorDecl] },
    ),
  );
  assert.equal(openRep.metrics.accessibleDoorways, 1);
  assert.equal(sealedRep.metrics.accessibleDoorways, 0);
  for (const [p, m] of [
    ['architecture', 'arch.composition'],
    ['facade', 'facade.openings'],
    ['interior', 'interior.circulation'],
  ] as const) {
    assert.ok(metricOf(openRep, p, m).score > metricOf(sealedRep, p, m).score);
  }
  assert.ok(metricOf(openRep, 'facade', 'facade.openings').detail.endsWith(', 1 doorway(s)'));
  assert.ok(metricOf(sealedRep, 'facade', 'facade.openings').detail.endsWith(', 0 doorway(s)'));
  assert.ok(
    metricOf(openRep, 'interior', 'interior.circulation').detail.endsWith(', 1 doorway(s)'),
  );
  assert.ok(
    metricOf(sealedRep, 'interior', 'interior.circulation').detail.endsWith(', 0 doorway(s)'),
  );
};

testMixedReachability();
testExemptAndRoomlessFloors();
testStandCellBoundary();
testDisconnectedElevatedPlatform();
testOutdoorStepsBoundary();
testInteriorRouteReachesElevatedPlatform();
testDeclaredEntrySocketValidation();
testSubterraneanAndWalledCourtyard();
testCourtyardWallCrossReturnToGround();
testAccessibleDoorwayCounts();
console.log('ashfox structure circulation reachability and doorway count tests ok');
