import { testStructureCatalog } from '../support/look';
import { testSurfaceCatalog } from '../support/look';
import { cell } from '../support/blocks';
import assert from 'node:assert/strict';
import { analyzeCirculation } from '../../src/audit/structure/circulation';
import { analyzeEnclosure } from '../../src/audit/structure/enclosure';
import { buildPaletteMeta } from '../../src/audit/structure/paletteMeta';
import { computeStructureLighting } from '../../src/compiler/structure/mesh/lighting';
import { buildPlayableStructureMeta } from '../../src/compiler/structure/meta/playableMeta';
import { describeBlockState } from '../../src/compiler/structure/tiles/blocks';
import { evaluateStructureQuality, type StructureGrid } from '../../src/index';
import { publishReadonly } from '../../src/readonlyBuffer';

type Room = StructureGrid['rooms'][number];
type Floor = StructureGrid['floors'][number];
type Opening = StructureGrid['openings'][number];

const STATES = [
  'minecraft:air',
  'minecraft:stone',
  'minecraft:oak_door[facing=north,half=lower,hinge=left,open=false]',
  'minecraft:oak_door[facing=north,half=upper,hinge=left,open=false]',
  'minecraft:oak_door',
  'minecraft:ladder[facing=south]',
] as const;

const room = (name: string, from: Room['from'], to: Room['to']): Room => ({
  name,
  from,
  to,
  kind: 'living',
  enclosed: true,
  acousticSpace: 'timber_room',
});

const floor = (name: string, y: number): Floor => ({ name, y, height: 4 });

const buildGrid = (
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
    for (let y = y0; y <= y1; y += 1) {
      for (let z = z0; z <= z1; z += 1) {
        for (let x = x0; x <= x1; x += 1) {
          const shell = x === x0 || x === x1 || z === z0 || z === z1 || y === y0 || y === y1;
          set(x, y, z, shell ? 1 : 0);
        }
      }
    }
  }
  for (const [x, y, z, state] of edits) set(x, y, z, state);
  return {
    id: 'circ_doors_fixture',
    trim: testStructureCatalog.trim,
    dataVersion: 3955,
    density: 2,
    seed: 1,
    size,
    states: [...STATES].map(cell),
    voxels: publishReadonly(voxels),
    customTags: new Array<string | null>(voxels.length).fill(null),
    customPlacements: [],
    floors,
    rooms,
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
    ...overrides,
  };
};

const runCirc = (grid: StructureGrid) => {
  const palette = buildPaletteMeta(grid.states);
  return analyzeCirculation(grid, palette, analyzeEnclosure(grid, palette).interiorMask);
};

const runAudit = (grid: StructureGrid) => {
  const { lighting, lights } = computeStructureLighting(
    grid,
    grid.states.map(describeBlockState),
    {},
  );
  return evaluateStructureQuality(
    grid,
    0,
    lighting,
    { batches: [], textures: {}, instances: [], rawFaceCount: 0, mergedQuadCount: 0 },
    lights,
  );
};

const metricOf = (report: ReturnType<typeof runAudit>, pillarId: string, metricId: string) =>
  report.pillars.find((p) => p.id === pillarId)!.metrics.find((m) => m.id === metricId)!;

const courtyardWallEdits = (
  x0: number,
  x1: number,
  z0: number,
  z1: number,
  yMax: number,
): [number, number, number, number][] => {
  const edits: [number, number, number, number][] = [];
  for (let y = 0; y <= yMax; y += 1) {
    for (let x = x0; x <= x1; x += 1) edits.push([x, y, z0, 1], [x, y, z1, 1]);
    for (let z = z0; z <= z1; z += 1) edits.push([x0, y, z, 1], [x1, y, z, 1]);
  }
  return edits;
};

const testInaccessibleDeclaredDoors = (): void => {
  const hall = room('hall', [3, 0, 3], [8, 4, 8]);
  const upper = room('upper', [3, 4, 3], [8, 8, 8]);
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

  // Declared doors walled over with solid stone must not count as accessible.
  const walledOver = buildGrid([hall], [floor('ground', 0)], [], {
    openings: [groundDecl, sideDecl],
  });
  const walledRes = runCirc(walledOver);
  assert.equal(walledRes.declaredDoorways, 2);
  assert.equal(walledRes.accessibleDoorways, 0);
  assert.deepEqual(walledRes.accessibleDoorwayIds, []);

  // Declared door with upper half blocked by solid stone has no capsule clearance.
  const blockedHeadroom = buildGrid([hall], [floor('ground', 0)], [[5, 1, 3, 2]], {
    openings: [groundDecl],
  });
  const headroomRes = runCirc(blockedHeadroom);
  assert.equal(headroomRes.declaredDoorways, 1);
  assert.equal(headroomRes.accessibleDoorways, 0);
  assert.deepEqual(headroomRes.accessibleDoorwayIds, []);

  // Door blocks enclosed inside a sealed perimeter wall are unreachable.
  const sealed = buildGrid(
    [hall],
    [floor('ground', 0)],
    [[5, 1, 3, 2], [5, 2, 3, 3], ...courtyardWallEdits(1, 10, 1, 10, 3)],
    { openings: [groundDecl] },
  );
  const sealedRes = runCirc(sealed);
  assert.equal(sealedRes.declaredDoorways, 1);
  assert.equal(sealedRes.accessibleDoorways, 0);
  assert.deepEqual(sealedRes.accessibleDoorwayIds, []);

  // Mix of 1 accessible door and 2 inaccessible declared doors (walled over + unreachable storey).
  const mixed = buildGrid(
    [hall, upper],
    [floor('ground', 0), floor('upper', 4)],
    [
      [5, 1, 3, 2],
      [5, 2, 3, 3],
      [5, 5, 3, 2],
      [5, 6, 3, 3],
    ],
    { openings: [groundDecl, sideDecl, upperDecl] },
  );
  const mixedRes = runCirc(mixed);
  assert.equal(mixedRes.declaredDoorways, 3);
  assert.equal(mixedRes.accessibleDoorways, 1);
  assert.deepEqual(mixedRes.accessibleDoorwayIds, ['door(5,1,3)']);
};

const testUpperLowerHalvesAndOrphanUpper = (): void => {
  const hall = room('hall', [2, 0, 2], [7, 5, 7]);

  // Standard 2-block door counts once.
  const standard = buildGrid(
    [hall],
    [floor('ground', 0)],
    [
      [4, 1, 2, 2],
      [4, 2, 2, 3],
    ],
  );
  const stdRes = runCirc(standard);
  assert.equal(stdRes.accessibleDoorways, 1);
  assert.deepEqual(stdRes.accessibleDoorwayIds, ['door(4,1,2)']);

  // Tall 3-block door (lower + two upper cells) still counts once.
  const tall = buildGrid(
    [hall],
    [floor('ground', 0)],
    [
      [4, 1, 2, 2],
      [4, 2, 2, 3],
      [4, 3, 2, 3],
    ],
  );
  const tallRes = runCirc(tall);
  assert.equal(tallRes.accessibleDoorways, 1);
  assert.deepEqual(tallRes.accessibleDoorwayIds, ['door(4,1,2)']);

  // Bare door states without half= property stacked vertically still count once.
  const bare = buildGrid(
    [hall],
    [floor('ground', 0)],
    [
      [4, 1, 2, 4],
      [4, 2, 2, 4],
    ],
  );
  const bareRes = runCirc(bare);
  assert.equal(bareRes.accessibleDoorways, 1);
  assert.deepEqual(bareRes.accessibleDoorwayIds, ['door(4,1,2)']);

  // An orphaned half=upper sitting directly on stone (reachable stand cell) is not a lower-half door.
  const orphanUpper = buildGrid(
    [hall],
    [floor('ground', 0)],
    [
      [4, 1, 2, 3],
      [4, 2, 2, 0],
    ],
  );
  const orphanRes = runCirc(orphanUpper);
  assert.equal(orphanRes.accessibleDoorways, 0);
  assert.deepEqual(orphanRes.accessibleDoorwayIds, []);
};

const testStackedDoorsAcrossStoreys = (): void => {
  const groundRoom = room('ground_hall', [2, 0, 2], [7, 4, 7]);
  const upperRoom = room('upper_hall', [2, 4, 2], [7, 8, 7]);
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

  // Disconnected upper storey: only ground door at (4,1,2) is accessible.
  const disconnected = buildGrid(
    [groundRoom, upperRoom],
    [floor('ground', 0), floor('upper', 4)],
    doors,
    {
      openings,
    },
  );
  const discRes = runCirc(disconnected);
  assert.equal(discRes.declaredDoorways, 2);
  assert.equal(discRes.accessibleDoorways, 1);
  assert.deepEqual(discRes.accessibleDoorwayIds, ['door(4,1,2)']);

  // Connected via interior ladder: both stacked doors at identical XZ=(4,2) remain distinct.
  const ladder: [number, number, number, number][] = [
    [5, 1, 5, 5],
    [5, 2, 5, 5],
    [5, 3, 5, 5],
    [5, 4, 5, 5],
    [5, 5, 5, 5],
  ];
  const connected = buildGrid(
    [groundRoom, upperRoom],
    [floor('ground', 0), floor('upper', 4)],
    [...doors, ...ladder],
    { openings },
  );
  const connRes = runCirc(connected);
  assert.equal(connRes.declaredDoorways, 2);
  assert.equal(connRes.accessibleDoorways, 2);
  assert.deepEqual(connRes.accessibleDoorwayIds, ['door(4,1,2)', 'door(4,5,2)']);

  // Subterranean originY shifts level-aware IDs identically to playableMeta navigation entryCells.
  const subConnected = { ...connected, originY: -4 };
  const subRes = runCirc(subConnected);
  const navEntries = buildPlayableStructureMeta(
    testSurfaceCatalog,
    subConnected,
    [],
  ).navigation.entryCells.map(([x, y, z]) => `door(${x},${y},${z})`);
  assert.deepEqual(subRes.accessibleDoorwayIds, ['door(4,-3,2)', 'door(4,1,2)']);
  assert.deepEqual(subRes.accessibleDoorwayIds, navEntries);
  assert.equal(subRes.accessibleDoorways, 2);
};

const testScoringConsumesMeasuredDoorways = (): void => {
  const hall = room('hall', [3, 0, 3], [9, 5, 9]);
  const doorDecl: Opening = {
    kind: 'door',
    room: 'hall',
    wall: 'north',
    from: [6, 1, 3],
    to: [6, 2, 3],
  };

  // Identical walled-over geometry with vs without a declared door must score identically.
  const undeclared = buildGrid([hall], [floor('ground', 0)], []);
  const declaredOnly = buildGrid([hall], [floor('ground', 0)], [], { openings: [doorDecl] });
  const undRep = runAudit(undeclared);
  const decRep = runAudit(declaredOnly);

  assert.equal(decRep.metrics.accessibleDoorways, 0);
  assert.equal(undRep.metrics.accessibleDoorways, 0);
  assert.equal(
    metricOf(decRep, 'architecture', 'arch.composition').score,
    metricOf(undRep, 'architecture', 'arch.composition').score,
  );
  assert.equal(
    metricOf(decRep, 'facade', 'facade.openings').score,
    metricOf(undRep, 'facade', 'facade.openings').score,
  );
  assert.equal(
    metricOf(decRep, 'interior', 'interior.circulation').score,
    metricOf(undRep, 'interior', 'interior.circulation').score,
  );
  assert.ok(metricOf(decRep, 'facade', 'facade.openings').detail.endsWith(', 0 doorway(s)'));
  assert.ok(metricOf(decRep, 'interior', 'interior.circulation').detail.endsWith(', 0 doorway(s)'));

  // Accessible door earns architecture, facade and interior credit; sealed inaccessible door does not.
  const openDoor = buildGrid(
    [hall],
    [floor('ground', 0)],
    [
      [6, 1, 3, 2],
      [6, 2, 3, 3],
    ],
    {
      openings: [doorDecl],
    },
  );
  const sealedDoor = buildGrid(
    [hall],
    [floor('ground', 0)],
    [[6, 1, 3, 2], [6, 2, 3, 3], ...courtyardWallEdits(1, 11, 1, 11, 4)],
    { openings: [doorDecl] },
  );
  const openRep = runAudit(openDoor);
  const sealedRep = runAudit(sealedDoor);

  assert.equal(openRep.metrics.accessibleDoorways, 1);
  assert.equal(sealedRep.metrics.accessibleDoorways, 0);
  assert.ok(
    metricOf(openRep, 'architecture', 'arch.composition').score >
      metricOf(sealedRep, 'architecture', 'arch.composition').score,
  );
  assert.ok(
    metricOf(openRep, 'facade', 'facade.openings').score >
      metricOf(sealedRep, 'facade', 'facade.openings').score,
  );
  assert.ok(
    metricOf(openRep, 'interior', 'interior.circulation').score >
      metricOf(sealedRep, 'interior', 'interior.circulation').score,
  );
  assert.ok(metricOf(openRep, 'facade', 'facade.openings').detail.endsWith(', 1 doorway(s)'));
  assert.ok(metricOf(sealedRep, 'facade', 'facade.openings').detail.endsWith(', 0 doorway(s)'));
  assert.ok(
    metricOf(openRep, 'interior', 'interior.circulation').detail.endsWith(', 1 doorway(s)'),
  );
  assert.ok(
    metricOf(sealedRep, 'interior', 'interior.circulation').detail.endsWith(', 0 doorway(s)'),
  );
};

testInaccessibleDeclaredDoors();
testUpperLowerHalvesAndOrphanUpper();
testStackedDoorsAcrossStoreys();
testScoringConsumesMeasuredDoorways();
console.log('ashfox accessible doorway count tests ok');
