import { dressingSource } from '../support/fixtures';
import { literal } from '../support/blocks';
import { testStructureCatalog, testBridgeProfiles } from '../support/look';
import { ambientSpec, INDEX_PATH, INDEX_SOURCE } from '../support/defaults';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { buildFrameRoofOp } from '../../src/compiler/structure/ops/frameOps';
import type { StructureOp } from '../../src/project/structure/contract';
import { compileStructureUnits, parseStructureSource, StructureInputError } from '../../src/index';
import { voxelAt } from '../../src/compiler/structure/gridQuery';
import type { StructureGrid } from '../../src/compiler/structure/contract';
import { resolveWorldAmbient } from '../../src/compiler/world/ambientDesign';
import { collectAmbientEmitters, type LitBuilding } from '../../src/compiler/world/village/ambient';
import { virtualLibraryLogicalPath } from '../../src/project/stdlib/resolve';

const file = 'opal_kiln.ashfox';
const compile = (
  width: number,
  anchor = 'corner = center;',
  style = 'gable',
  material = 'bricks',
) => {
  const source = `ashfox 1
structure opal_kiln {
  size = (7b, 16b, 7b);
  palette {
    step = oak_stairs;
    crest = oak_planks;
    opal_flue = ${material};
  }
  roof {
    from = (0b, 3b, 0b); to = (6b, 8b, 6b);
    style = ${style}; stair = step; ridge = crest;
    chimney { ${anchor} width = ${width}b; block = opal_flue; cap = true; }
  }
}`;
  const units = new Map([[file, parseStructureSource(source, file)]]);
  return compileStructureUnits(testStructureCatalog, file, units, {}, (_owner, spec) => spec).grid;
};

const { ambient } = resolveWorldAmbient(file, (key) =>
  key === INDEX_PATH
    ? INDEX_SOURCE
    : (dressingSource(key) ??
      fs.readFileSync(
        path.resolve(__dirname, '../../../..', 'packages', virtualLibraryLogicalPath(ambientSpec)),
        'utf8',
      )),
);

const kilnBuilding = (grid: StructureGrid): LitBuilding => {
  return {
    grid,
    placement: {
      settlement: 'yard',
      alias: grid.id,
      structure: grid.id,
      building: testStructureCatalog.building(['inn']),
      position: [0, 0, 0],
      facingDeg: 0,
      padElevation: 0,
      footprint: [7, 7],
      maxClearanceDelta: 0,
    },
    lights: [
      {
        id: 'kiln',
        kind: 'hearth',
        position: [0, 1, 0],
        radius: 3,
        intensity: 1,
        color: '#ffffff',
      },
    ],
  };
};
const smokePosition = (grid: StructureGrid) => {
  const building = kilnBuilding(grid);
  const samples = () => new Float32Array(9);
  return collectAmbientEmitters({
    ambient,
    heightfield: {
      size: 64,
      chunkSize: 64,
      chunksPerAxis: 1,
      chunkQuads: 2,
      gridSize: 3,
      cellSize: 32,
      seaLevel: -1,
      oceanFloor: -2,
      heightMin: 0,
      heightMax: 0,
      heights: samples(),
      normals: new Float32Array(27),
      temperature: samples(),
      moisture: samples(),
      climates: new Uint8Array(9),
      biomeProfiles: testBridgeProfiles.biomes,
      roadBindings: testBridgeProfiles.roadBindings,
      climateProfiles: testBridgeProfiles.climates,
      primaryClimate: testBridgeProfiles.primary,
      biomes: new Uint8Array(9),
      splatmap: new Uint8Array(36),
      roadMask: samples(),
      roadSurface: new Uint8Array(9),
      riverMask: samples(),
      waterLevel: samples(),
      cavePortalMask: new Uint8Array(9),
      skylight: samples(),
    },
    settlements: [
      {
        name: 'yard',
        at: [0, 0],
        radius: 10,
        safeZone: 10,
        padElevation: 0,
        placements: [building.placement],
      },
    ],
    buildingsBySettlement: new Map([['yard', [building]]]),
    sunlitRooms: [],
    pois: [],
    scatters: [],
  })
    .filter((e) => e.preset === 'chimney_smoke')
    .map((e) => e.position);
};

for (const [width, start, center] of [
  [1, 3, 0],
  [2, 2, -0.5],
  [3, 2, 0],
  [4, 1, -0.5],
] as const) {
  const grid = compile(width);
  const top = grid.chimneyTops?.[0];
  assert.ok(top);
  const y = top[1];
  for (let z = 0; z < 7; z++) {
    for (let x = 0; x < 7; x++) {
      const inside = x >= start && x < start + width && z >= start && z < start + width;
      assert.equal(
        (grid.states[voxelAt(grid, x, y, z)]
          ? literal(grid.states[voxelAt(grid, x, y, z)]!)
          : undefined) === 'minecraft:bricks',
        inside,
        `width ${width} at ${x},${z}`,
      );
    }
  }
  assert.deepEqual(smokePosition(grid), [[center, y + 2.2, center]]);
}
const shifted = compile(3, 'corner = center; offset = (1b, -1b);');
assert.deepEqual(smokePosition(shifted), [[1, shifted.chimneyTops![0]![1] + 2.2, -1]]);
const corner = compile(3, 'corner = se;');
assert.deepEqual(smokePosition(corner), [[1, corner.chimneyTops![0]![1] + 2.2, 1]]);
for (const width of [0, 5]) assert.throws(() => compile(width), StructureInputError);

import {
  computeFaceShade,
  computeStructureLighting,
} from '../../src/compiler/structure/mesh/lighting';
import { describeBlockState } from '../../src/compiler/structure/tiles/blocks';
for (const style of ['gable', 'flat_parapet']) {
  for (const material of ['bricks', 'oak_planks']) {
    const grid = compile(1, undefined, style, material);
    const top = grid.chimneyTops![0]!;
    const descriptors = grid.states.map(describeBlockState);
    const { lighting } = computeStructureLighting(grid, descriptors, {});
    const { colors } = computeFaceShade(
      grid,
      descriptors,
      lighting,
      ...top,
      'up',
      false,
      grid.size[1],
    );
    assert.deepEqual(colors, Array(12).fill(1));
  }
}

// Frame roof op chimney rotation, mirroring and local-bounds invariance.
{
  const roof = {
    op: 'roof',
    style: 'gable',
    axis: 'x',
    stair: 'stairs',
    ridge: 'ridge',
    chimneys: [
      { corner: 'center', offset: [2, 0], width: 1, rise: 2, block: 'brick' },
      { corner: 'nw', offset: [1, -2], width: 1, rise: 3, block: 'stone' },
    ],
  } as const satisfies StructureOp;
  const offset = [31, 6, -17] as const;
  for (const [rotate, mirrorX, center, corner, displacement] of [
    [90, false, [0, 2], 'ne', [2, 1]],
    [0, false, [2, 0], 'nw', [1, -2]],
    [0, true, [-2, 0], 'ne', [-1, -2]],
    [90, true, [0, -2], 'se', [2, -1]],
    [180, false, [-2, 0], 'se', [-1, 2]],
    [270, false, [0, -2], 'sw', [-2, -1]],
  ] as const) {
    assert.deepEqual(
      buildFrameRoofOp({ ...roof, on: 'hall' }, { rotate, mirrorX, offset }).chimneys,
      [
        { ...roof.chimneys[0], offset: center },
        { ...roof.chimneys[1], corner, offset: displacement },
      ],
    );
  }
  const local = { ...roof, from: [0, 4, 0], to: [8, 4, 8] } as const;
  assert.equal(buildFrameRoofOp(local, { rotate: 90, mirrorX: true, offset }), local);
}
