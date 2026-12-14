import { testSurfaces } from '../support/look';
import { ambientSpec, INDEX_PATH, INDEX_SOURCE } from '../support/defaults';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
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
  material = 'minecraft:bricks',
) => {
  const source = `ashfox 1
structure opal_kiln {
  size = (7b, 16b, 7b);
  palette {
    step = "minecraft:oak_stairs";
    crest = "minecraft:oak_planks";
    opal_flue = "${material}";
  }
  roof {
    from = (0b, 3b, 0b); to = (6b, 8b, 6b);
    style = ${style}; stair = step; ridge = crest;
    chimney { ${anchor} width = ${width}b; block = opal_flue; cap = true; }
  }
}`;
  const units = new Map([[file, parseStructureSource(source, file)]]);
  return compileStructureUnits(testSurfaces, file, units, {}, (_owner, spec) => spec).grid;
};

const { ambient } = resolveWorldAmbient(file, (key) =>
  key === INDEX_PATH
    ? INDEX_SOURCE
    : fs.readFileSync(
        path.resolve(__dirname, '../../../..', 'packages', virtualLibraryLogicalPath(ambientSpec)),
        'utf8',
      ),
);

const kilnBuilding = (grid: StructureGrid): LitBuilding => {
  return {
    grid,
    placement: {
      settlement: 'yard',
      alias: grid.id,
      structure: grid.id,
      role: 'inn',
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
        grid.states[voxelAt(grid, x, y, z)] === 'minecraft:bricks',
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

import { sampleVertexWeather } from '../../src/compiler/structure/weather/vertexWeather';
function soot(grid: StructureGrid, x: number, y: number, z: number) {
  const sample = { r: 0, g: 0, b: 0, bucket: 0 };
  sampleVertexWeather(
    grid,
    { size: grid.size, sky: new Uint8Array(0) },
    x,
    y,
    z,
    x,
    grid.size[1],
    z,
    'up',
    sample,
  );
  return sample.bucket & 3;
}
for (const style of ['gable', 'flat_parapet']) {
  for (const material of ['minecraft:bricks', 'minecraft:oak_planks']) {
    const grid = compile(1, undefined, style, material);
    const top = grid.chimneyTops![0]!;
    const voxels = new Proxy(grid.voxels, {
      get() {
        throw Error('unexpected soot discovery read');
      },
    });
    assert.equal(soot({ ...grid, voxels }, ...top), 2);
    assert.equal(soot({ ...grid, chimneyTops: undefined, chimneyCount: 0 }, ...top), 0);
  }
}

for (const count of [8, 512]) {
  let reads = 0;
  const chimneyTops = Array.from(
    { length: count },
    (_, i) =>
      new Proxy([3 + 5 * i, 6, 3] as const, {
        get(target, key) {
          reads++;
          return Reflect.get(target, key);
        },
      }),
  );
  const grid = { ...shifted, chimneyTops: [...chimneyTops, [3, 8, 3] as const] };
  assert.equal(soot(grid, 3, 6, 3), 2);
  const initial = reads;
  for (let y = 3; y <= 10; y++) {
    for (let dx = 0; dx <= 2; dx++) {
      const strong = dx <= 1 && y >= 5 && y <= 9;
      assert.equal(soot(grid, 3 + dx, y, 3), strong ? 2 : y >= 4 && y <= 9 ? 1 : 0);
    }
    assert.equal(soot(grid, 3, y, 6), 0);
  }
  assert.equal(reads, initial);
}
