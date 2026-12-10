import { publishReadonly } from '../../src/readonlyBuffer';
import assert from 'node:assert/strict';
import {
  evaluateStructureQuality,
  type StructureGrid,
  type StructureProduct,
} from '../../src/index';

type StructureBakedMesh = StructureProduct['bakedMesh'];
type StructureLightingField = StructureProduct['lighting'];

const makeGrid = (size: readonly [number, number, number]) => {
  const [w, h, d] = size;
  const voxels = new Int32Array(w * h * d).fill(-1);
  const states = ['minecraft:air'];
  const stateIdx = new Map<string, number>([['minecraft:air', 0]]);
  const customTags = new Array<string | null>(w * h * d).fill(null);

  const set = (x: number, y: number, z: number, state: string): void => {
    let idx = stateIdx.get(state);
    if (idx === undefined) {
      idx = states.length;
      states.push(state);
      stateIdx.set(state, idx);
    }
    voxels[(y * d + z) * w + x] = idx;
  };

  const grid: StructureGrid = {
    id: 'blank_wall_audit_test',
    dataVersion: 3955,
    density: 2,
    seed: 1,
    size,
    states,
    voxels: publishReadonly(voxels),
    customTags,
    customPlacements: [],
    floors: [],
    rooms: [],
    openings: [],
    sockets: [],
    hasRoofTrim: false,
    roofCount: 0,
    dormerCount: 0,
    chimneyCount: 0,
    semanticStats: {
      roomCount: 0,
      facadeCount: 0,
      stairCount: 0,
      weatheringCount: 0,
      rawSetCount: 0,
    },
  };
  return { grid, set };
};

const fillBox = (
  set: (x: number, y: number, z: number, state: string) => void,
  from: readonly [number, number, number],
  to: readonly [number, number, number],
  state: string,
): void => {
  for (let y = from[1]; y <= to[1]; y += 1) {
    for (let z = from[2]; z <= to[2]; z += 1) {
      for (let x = from[0]; x <= to[0]; x += 1) set(x, y, z, state);
    }
  }
};

const emptyLighting = (size: readonly [number, number, number]): StructureLightingField => ({
  size,
  sky: new Uint8Array(size[0] * size[1] * size[2]),
});

const emptyMesh: StructureBakedMesh = {
  batches: [],
  textures: {},
  instances: [],
  rawFaceCount: 0,
  mergedQuadCount: 0,
};

const gateById = (report: ReturnType<typeof evaluateStructureQuality>, id: string) =>
  report.hardGates.find((gate) => gate.id === id)!;

const testMaxBlankExteriorWallGate = (): void => {
  const blankBox = makeGrid([12, 9, 10]);
  fillBox(blankBox.set, [1, 0, 1], [10, 0, 8], 'minecraft:cobblestone');
  fillBox(blankBox.set, [1, 1, 1], [10, 6, 8], 'minecraft:white_terracotta');
  fillBox(blankBox.set, [2, 1, 2], [9, 6, 7], 'minecraft:air');
  fillBox(blankBox.set, [1, 7, 1], [10, 7, 8], 'minecraft:spruce_planks');
  blankBox.set(5, 1, 8, 'minecraft:oak_door[facing=north,half=lower,hinge=left,open=false]');
  blankBox.set(5, 2, 8, 'minecraft:oak_door[facing=north,half=upper,hinge=left,open=false]');
  blankBox.set(5, 1, 4, 'minecraft:torch');

  const blankRep = evaluateStructureQuality(
    blankBox.grid,
    0,
    emptyLighting([12, 9, 10]),
    emptyMesh,
  );
  assert.equal(gateById(blankRep, 'max_blank_exterior_wall').passed, false);
  assert.ok(blankRep.score <= 45);

  for (const x of [1, 5, 10]) {
    fillBox(blankBox.set, [x, 1, 1], [x, 6, 1], 'minecraft:dark_oak_log[axis=y]');
    fillBox(blankBox.set, [x, 1, 8], [x, 6, 8], 'minecraft:dark_oak_log[axis=y]');
  }
  for (const [wx, wz] of [
    [3, 1],
    [8, 1],
    [1, 4],
    [10, 4],
    [3, 8],
    [8, 8],
  ] as const) {
    blankBox.set(wx, 2, wz, 'minecraft:glass_pane');
    blankBox.set(wx, 3, wz, 'minecraft:glass_pane');
  }
  const fixedRep = evaluateStructureQuality(
    blankBox.grid,
    0,
    emptyLighting([12, 9, 10]),
    emptyMesh,
  );
  assert.equal(
    gateById(fixedRep, 'max_blank_exterior_wall').passed,
    true,
    JSON.stringify(gateById(fixedRep, 'max_blank_exterior_wall')),
  );
};

const testSteppedComponentFindsQualifyingRect = (): void => {
  // 30x2 base (60 area, h=2) + 10x4 extension above -> contains qualifying 10x6 blank rectangle.
  const g = makeGrid([34, 9, 8]);
  fillBox(g.set, [1, 0, 1], [32, 0, 6], 'minecraft:cobblestone');
  fillBox(g.set, [1, 1, 1], [32, 2, 6], 'minecraft:white_terracotta');
  fillBox(g.set, [11, 3, 1], [20, 6, 6], 'minecraft:white_terracotta');
  fillBox(g.set, [2, 1, 2], [31, 2, 5], 'minecraft:air');
  fillBox(g.set, [12, 3, 2], [19, 6, 5], 'minecraft:air');
  for (const z of [1, 6]) {
    g.set(3, 1, z, 'minecraft:oak_door[facing=north,half=lower,hinge=left,open=false]');
    g.set(3, 2, z, 'minecraft:oak_door[facing=north,half=upper,hinge=left,open=false]');
  }
  const rep = evaluateStructureQuality(g.grid, 0, emptyLighting([34, 9, 8]), emptyMesh);
  assert.equal(gateById(rep, 'max_blank_exterior_wall').passed, false);
  assert.ok(
    gateById(rep, 'max_blank_exterior_wall').message.includes('10x6'),
    gateById(rep, 'max_blank_exterior_wall').message,
  );

  // Non-light wall with 30x3 base (h=3 < 4) + 10x1 above + door -> 10x4 qualifies over wider 3x-high base.
  const stone = makeGrid([34, 7, 8]);
  fillBox(stone.set, [1, 0, 1], [32, 0, 6], 'minecraft:cobblestone');
  fillBox(stone.set, [1, 1, 1], [32, 3, 6], 'minecraft:stone_bricks');
  fillBox(stone.set, [11, 4, 1], [20, 4, 6], 'minecraft:stone_bricks');
  fillBox(stone.set, [2, 1, 2], [31, 3, 5], 'minecraft:air');
  fillBox(stone.set, [12, 4, 2], [19, 4, 5], 'minecraft:air');
  for (const z of [1, 6]) {
    stone.set(3, 1, z, 'minecraft:oak_door[facing=north,half=lower,hinge=left,open=false]');
    stone.set(3, 2, z, 'minecraft:oak_door[facing=north,half=upper,hinge=left,open=false]');
  }
  const stoneRep = evaluateStructureQuality(stone.grid, 0, emptyLighting([34, 7, 8]), emptyMesh);
  assert.equal(gateById(stoneRep, 'max_blank_exterior_wall').passed, false);
  assert.ok(
    gateById(stoneRep, 'max_blank_exterior_wall').message.includes('10x4'),
    gateById(stoneRep, 'max_blank_exterior_wall').message,
  );
};

const testCheckerboardElevationBoundedPerformance = (): void => {
  const g = makeGrid([64, 34, 8]);
  fillBox(g.set, [1, 0, 1], [62, 0, 6], 'minecraft:cobblestone');
  for (let y = 1; y <= 32; y += 1) {
    for (let x = 1; x <= 62; x += 1) {
      const mat = (x + y) % 2 === 0 ? 'minecraft:white_terracotta' : 'minecraft:stone_bricks';
      g.set(x, y, 1, mat);
      g.set(x, y, 6, mat);
    }
  }
  const t0 = performance.now();
  const rep = evaluateStructureQuality(g.grid, 0, emptyLighting([64, 34, 8]), emptyMesh);
  const elapsedMs = performance.now() - t0;
  assert.equal(gateById(rep, 'max_blank_exterior_wall').passed, true);
  assert.ok(elapsedMs < 500, `Expected checkerboard blankWall scan < 500ms, got ${elapsedMs}ms`);
};

const testBlankUnarticulatedGableTriangleFails = (): void => {
  // Pitched gable end (z=1 and z=6) with ground floor door/windows but blank upper gable triangle.
  const g = makeGrid([11, 10, 8]);
  fillBox(g.set, [1, 0, 1], [9, 0, 6], 'minecraft:cobblestone');
  fillBox(g.set, [1, 1, 1], [9, 3, 6], 'minecraft:white_terracotta');
  fillBox(g.set, [2, 1, 2], [8, 3, 5], 'minecraft:air');
  g.set(5, 1, 1, 'minecraft:oak_door[facing=north,half=lower,hinge=left,open=false]');
  g.set(5, 2, 1, 'minecraft:oak_door[facing=north,half=upper,hinge=left,open=false]');
  g.set(3, 2, 1, 'minecraft:glass_pane');
  g.set(7, 2, 1, 'minecraft:glass_pane');
  g.set(3, 2, 6, 'minecraft:glass_pane');
  g.set(7, 2, 6, 'minecraft:glass_pane');
  for (let row = 0; row < 4; row += 1) {
    const y = 4 + row;
    const lx = 1 + row;
    const rx = 9 - row;
    for (let z = 1; z <= 6; z += 1) {
      g.set(lx, y, z, 'minecraft:spruce_stairs[facing=east]');
      g.set(rx, y, z, 'minecraft:spruce_stairs[facing=west]');
      if (z === 1 || z === 6) {
        for (let x = lx + 1; x <= rx - 1; x += 1) g.set(x, y, z, 'minecraft:white_terracotta');
      }
    }
  }
  for (let z = 1; z <= 6; z += 1) g.set(5, 8, z, 'minecraft:spruce_slab');

  const unarticulated = evaluateStructureQuality(g.grid, 0, emptyLighting([11, 10, 8]), emptyMesh);
  const blankGate = gateById(unarticulated, 'max_blank_exterior_wall');
  assert.equal(blankGate.passed, false);
  assert.ok(blankGate.message.toLowerCase().includes('gable'), blankGate.message);

  const articulated = evaluateStructureQuality(g.grid, 0, emptyLighting([11, 10, 8]), {
    ...emptyMesh,
    trimCount: 32,
    articulatedGables: ['north:1', 'south:6'],
  });
  assert.equal(gateById(articulated, 'max_blank_exterior_wall').passed, true);

  g.set(5, 5, 1, 'minecraft:glass_pane');
  g.set(5, 5, 6, 'minecraft:glass_pane');
  const windowed = evaluateStructureQuality(g.grid, 0, emptyLighting([11, 10, 8]), emptyMesh);
  assert.equal(gateById(windowed, 'max_blank_exterior_wall').passed, true);
};

testMaxBlankExteriorWallGate();
testSteppedComponentFindsQualifyingRect();
testCheckerboardElevationBoundedPerformance();
testBlankUnarticulatedGableTriangleFails();
console.log('ashfox blank exterior wall audit test ok');
