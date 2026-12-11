import assert from 'node:assert/strict';
import { analyzeCirculation } from '../../src/audit/structure/circulation';
import { analyzeEnclosure } from '../../src/audit/structure/enclosure';
import { buildPaletteMeta } from '../../src/audit/structure/paletteMeta';
import { computeStructureLighting } from '../../src/compiler/structure/mesh/lighting';
import { describeBlockState } from '../../src/compiler/structure/tiles/blocks';
import { evaluateStructureQuality, type StructureGrid } from '../../src/index';
import { publishReadonly } from '../../src/readonlyBuffer';

type Room = StructureGrid['rooms'][number];
type Floor = StructureGrid['floors'][number];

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
    id: 'circulation_fixture',
    dataVersion: 3955,
    density: 2,
    seed: 1,
    size,
    states: [
      'minecraft:air',
      'minecraft:stone',
      'minecraft:oak_door[facing=north,half=lower,hinge=left,open=false]',
      'minecraft:oak_door[facing=north,half=upper,hinge=left,open=false]',
    ],
    voxels: publishReadonly(voxels),
    customTags: new Array<string | null>(voxels.length).fill(null),
    customPlacements: [],
    floors,
    rooms: rooms.map((fixture) => fixture.room),
    openings: [],
    sockets: [],
    hasRoofTrim: false,
    roofCount: 0,
    dormerCount: 0,
    chimneyCount: 0,
    semanticStats: {
      roomCount: rooms.length,
      facadeCount: 0,
      stairCount: 0,
      weatheringCount: 0,
      rawSetCount: 0,
    },
  };
};

const circulation = (grid: StructureGrid) => {
  const palette = buildPaletteMeta(grid.states);
  return analyzeCirculation(grid, palette, analyzeEnclosure(grid, palette).interiorMask);
};

const circulationGate = (grid: StructureGrid, expectedLightSources: number) => {
  const { lighting, lights } = computeStructureLighting(grid, grid.states.map(describeBlockState));
  const report = evaluateStructureQuality(
    grid,
    0,
    lighting,
    { batches: [], textures: {}, instances: [], rawFaceCount: 0, mergedQuadCount: 0 },
    lights,
  );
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
    states: [...grid.states, 'minecraft:glowstone'],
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

testMixedReachability();
testExemptAndRoomlessFloors();
testStandCellBoundary();
console.log('ashfox structure circulation reachability tests ok');
