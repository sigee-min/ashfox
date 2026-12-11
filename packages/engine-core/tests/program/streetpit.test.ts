import assert from 'node:assert/strict';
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

const makeTerrain = (): StreetTreeTerrainView => {
  const gridSize = 33;
  const length = gridSize * gridSize;
  return {
    gridSize,
    size: 16,
    chunkSize: 8,
    cellSize: 0.5,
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
  const site = { roads: [], settlements: [], terrain };
  const violation = roadway ? 'urban roadway' : null;
  terrain.roadSurface[adjacent] = surface;
  terrain.roadMask[adjacent] = mask;
  assert.equal(streetTreeSiteViolation(at, site), violation, `${name} beside the pit centre`);
  terrain.roadSurface[adjacent] = DIRT;
  terrain.roadMask[adjacent] = 0;

  for (const ensureMask of [false, true]) {
    terrain.roadSurface[centre] = surface;
    terrain.roadMask[centre] = mask;
    assert.equal(isUrbanRoadwayCell(terrain, centre), roadway, `${name} roadway classification`);
    assert.equal(streetTreeSiteViolation(at, site), violation, `${name} at the pit centre`);
    markStreetTreeGrateCell(terrain, at, ensureMask);
    assert.equal(
      terrain.roadSurface[centre],
      roadway ? surface : SURFACES.treeGrate,
      `${name} after grate stamp (ensureMask=${ensureMask})`,
    );
    assert.equal(
      terrain.roadMask[centre],
      Math.fround(!roadway && ensureMask ? Math.max(mask, 0.82) : mask),
      `${name} mask after grate stamp (ensureMask=${ensureMask})`,
    );
  }
};

for (const [name, surface] of Object.entries(SURFACES)) {
  checkSurface(name, surface, 0.25, roadwayBySurface[surface]);
}
checkSurface('dry dirt', DIRT, 0, false);
checkSurface('asphalt below the roadway mask threshold', ASPHALT, 0.87, false);
checkSurface('asphalt above the roadway mask threshold', ASPHALT, 0.89, true);
