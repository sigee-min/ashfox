import { testGrowth } from '../support/fixtures';
import assert from 'node:assert/strict';
import type { WorldCompiledRoad } from '../../src/compiler/world/contract';
import type { PlacementBox } from '../../src/compiler/world/footprint';
import { growPlacementBox, intersectingCells } from '../../src/compiler/world/siteGeometry';
import { gridCellIndex, type Xz } from '../../src/compiler/world/village/contract';
import {
  URBAN_ROAD_SURFACE_CODES as SURFACES,
  surfaceIndexOf,
} from '../../src/compiler/world/village/regime';
import {
  isUrbanRoadwayCell,
  markStreetTreeGrateCell,
  streetTreeSiteViolation,
  type StreetTreeTerrainView,
} from '../../src/compiler/world/village/streetTreeSite';

const roadwayBySurface = {
  [SURFACES.asphaltLaneDashed]: true,
  [SURFACES.asphaltCrosswalk]: true,
  [SURFACES.sidewalkPaver]: false,
  [SURFACES.curbStone]: false,
  [SURFACES.stormDrainGrate]: false,
  [SURFACES.manholeCover]: true,
  [SURFACES.treeGrate]: false,
  [SURFACES.asphaltLaneDashedX]: true,
  [SURFACES.asphaltCrosswalkX]: true,
  [SURFACES.laneSolid]: true,
  [SURFACES.stopBar]: true,
  [SURFACES.medianCurb]: false,
  [SURFACES.medianPlanted]: false,
} satisfies Record<(typeof SURFACES)[keyof typeof SURFACES], boolean>;

const DIRT = surfaceIndexOf('dirt');
const ASPHALT = surfaceIndexOf('asphalt');

const makeTerrain = (size = 16, cellSize = 0.5): StreetTreeTerrainView => {
  const gridSize = size / cellSize + 1;
  const length = gridSize * gridSize;
  return {
    gridSize,
    size,
    chunkSize: 8,
    cellSize,
    seaLevel: 0,
    heights: new Float32Array(length).fill(4),
    riverMask: new Float32Array(length),
    waterLevel: new Float32Array(length),
    roadMask: new Float32Array(length),
    roadSurface: new Uint8Array(length).fill(DIRT),
  };
};

const checkSurface = (name: string, surface: number, mask: number, roadway: boolean): void => {
  const terrain = makeTerrain();
  const at: Xz = [-0.5, 0.5];
  const centre = gridCellIndex(terrain, ...at);
  // This cell lies inside the pit on the far side of the chunk boundary at x = 0.
  const adjacent = gridCellIndex(terrain, 0, at[1]);
  const site = { growth: testGrowth, fixtures: {}, roads: [], settlements: [], terrain };
  const violation = roadway ? 'urban roadway' : null;
  terrain.roadSurface[adjacent] = surface;
  terrain.roadMask[adjacent] = mask;
  assert.equal(streetTreeSiteViolation(at, site), violation, `${name} beside the pit centre`);
  terrain.roadSurface[adjacent] = DIRT;
  terrain.roadMask[adjacent] = 0;

  terrain.roadSurface[centre] = surface;
  terrain.roadMask[centre] = mask;
  assert.equal(isUrbanRoadwayCell(terrain, centre), roadway, `${name} roadway classification`);
  assert.equal(streetTreeSiteViolation(at, site), violation, `${name} at the pit centre`);
  markStreetTreeGrateCell(terrain, at);
  assert.equal(
    terrain.roadSurface[centre],
    roadway ? surface : SURFACES.treeGrate,
    `${name} after grate stamp`,
  );
  assert.equal(
    terrain.roadMask[centre],
    Math.fround(roadway ? mask : Math.max(mask, 0.82)),
    `${name} mask after grate stamp`,
  );
};

for (const [name, surface] of Object.entries(SURFACES)) {
  checkSurface(name, surface, 0.25, roadwayBySurface[surface]);
}
checkSurface('dry dirt', DIRT, 0, false);
checkSurface('asphalt below the roadway mask threshold', ASPHALT, 0.87, false);
checkSurface('asphalt above the roadway mask threshold', ASPHALT, 0.89, true);

import { blockCentre } from '../../src/compiler/world/columnGrid';
const columns = { size: 128, chunkSize: 64, gridSize: 129 };
assert.deepEqual(blockCentre(columns, [-0.01, 2.99]), [-0.5, 2.5]);
assert.deepEqual(blockCentre(columns, [-2, 0]), [-1.5, 0.5]);

const rotated: PlacementBox = { position: [-2, 3, -2], facingDeg: 45, footprint: [3.5, 0.75] };
assert.deepEqual(growPlacementBox(rotated, 0.25), {
  position: [-2, 3, -2],
  facingDeg: 45,
  footprint: [4, 1.25],
});
assert.deepEqual(rotated.footprint, [3.5, 0.75]);

const grid = { size: 8, gridSize: 5, cellSize: 2 };
const cellIndices = (box: PlacementBox) => [...intersectingCells(grid, box)].map(({ idx }) => idx);
assert.deepEqual(cellIndices(rotated), [1, 2, 5, 6, 7, 10, 11]);
assert.deepEqual(cellIndices({ ...rotated, facingDeg: 90 }), [1, 6, 11]);

const touching: PlacementBox = { position: [-2, 0, 0], facingDeg: 0, footprint: [2, 2] };
assert.deepEqual([...intersectingCells(grid, touching)], [{ idx: 11, cx: -2, cz: 0 }]);
assert.deepEqual(cellIndices({ ...touching, position: [-1.99, 0, 0] }), [11, 12]);
assert.deepEqual(cellIndices({ ...touching, position: [-4.5, 0, -4.5] }), [0]);
assert.deepEqual(cellIndices({ ...touching, position: [-7, 0, 0] }), []);

const terrain = makeTerrain(12, 2);
const site = { growth: testGrowth, fixtures: {}, roads: [], settlements: [], terrain };
const at = [-2.95, -2.9] as const;
assert.equal(streetTreeSiteViolation(at, site), null);

// The pit overlaps these neighbouring cells while its centre stays on dry ground.
const wetCell = gridCellIndex(terrain, -4, -4);
const roadCell = gridCellIndex(terrain, -2, -4);
terrain.riverMask[wetCell] = 0.2;
terrain.roadSurface[roadCell] = SURFACES.laneSolid;
assert.equal(streetTreeSiteViolation(at, site), 'water');
terrain.riverMask[wetCell] = 0;
assert.equal(streetTreeSiteViolation(at, site), 'urban roadway');
terrain.roadSurface[roadCell] = DIRT;
assert.equal(streetTreeSiteViolation(at, site), null);
assert.equal(streetTreeSiteViolation([-3.5, -2.5], site), 'pit out of bounds');

const roadAt = (x: number): WorldCompiledRoad => ({
  name: 'test_road',
  kind: 'road',
  surface: 'asphalt',
  width: 2,
  maxSlopeLimit: 1,
  actualMaxSlope: 0,
  points: [
    [x, 0, -8],
    [x, 0, 8],
  ],
});
assert.equal(
  streetTreeSiteViolation([0.5, 0.5], {
    growth: testGrowth,
    fixtures: {},
    roads: [roadAt(3.59)],
    settlements: [],
  }),
  'road carriageway',
);
assert.equal(
  streetTreeSiteViolation([0.5, 0.5], {
    growth: testGrowth,
    fixtures: {},
    roads: [roadAt(3.61)],
    settlements: [],
  }),
  null,
);
