import { testStructureCatalog } from '../support/look';
import { cell } from '../support/blocks';
import { testSurfaceCatalog } from '../support/look';
import { publishReadonly } from '../../src/readonlyBuffer';
import assert from 'node:assert/strict';
import {
  buildStructureBakedMesh,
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
    trim: testStructureCatalog.trim,
    dataVersion: 3955,
    density: 2,
    seed: 1,
    size,
    get states() {
      return states.map(cell);
    },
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
    [],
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
    [],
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
  const rep = evaluateStructureQuality(g.grid, 0, emptyLighting([34, 9, 8]), emptyMesh, []);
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
  const stoneRep = evaluateStructureQuality(
    stone.grid,
    0,
    emptyLighting([34, 7, 8]),
    emptyMesh,
    [],
  );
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
  const rep = evaluateStructureQuality(g.grid, 0, emptyLighting([64, 34, 8]), emptyMesh, []);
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

  const unarticulated = evaluateStructureQuality(
    g.grid,
    0,
    emptyLighting([11, 10, 8]),
    emptyMesh,
    [],
  );
  const blankGate = gateById(unarticulated, 'max_blank_exterior_wall');
  assert.equal(blankGate.passed, false);
  assert.ok(blankGate.message.toLowerCase().includes('gable'), blankGate.message);

  const articulated = evaluateStructureQuality(
    g.grid,
    0,
    emptyLighting([11, 10, 8]),
    {
      ...emptyMesh,
      trimCount: 32,
      articulatedGables: ['north:1:5:5', 'south:6:5:5'],
    },
    [],
  );
  assert.equal(gateById(articulated, 'max_blank_exterior_wall').passed, true);

  g.set(5, 5, 1, 'minecraft:glass_pane');
  g.set(5, 5, 6, 'minecraft:glass_pane');
  const windowed = evaluateStructureQuality(g.grid, 0, emptyLighting([11, 10, 8]), emptyMesh, []);
  assert.equal(gateById(windowed, 'max_blank_exterior_wall').passed, true);
};

const oracleIsViolation = (
  isLight: boolean,
  hasOpening: boolean,
  compArea: number,
  rw: number,
  rh: number,
  hasTrim: boolean,
): boolean => {
  if (rw < 4 || rh < 3) return false;
  const area = rw * rh;
  if (hasTrim && rh <= 5 && area <= 44 && (compArea <= 44 || hasOpening)) return false;
  if (isLight) return area >= 30 || (!hasOpening && compArea >= 40);
  return (rh >= 4 && area >= 32) || (!hasOpening && compArea >= 46);
};

const scanOracleRow = (
  heights: Int32Array,
  isLight: boolean,
  hasOpening: boolean,
  compArea: number,
  hasTrim: boolean,
  best: { vArea: number; vW: number; vH: number; qArea: number; qW: number; qH: number },
): void => {
  for (let u = 0; u < heights.length; u += 1) {
    let minH = heights[u]!;
    for (let u2 = u; u2 < heights.length && heights[u2]! > 0; u2 += 1) {
      minH = Math.min(minH, heights[u2]!);
      const rw = u2 - u + 1;
      if (rw < 4 || minH < 3) continue;
      const area = rw * minH;
      if (area > best.qArea) {
        best.qArea = area;
        best.qW = rw;
        best.qH = minH;
      }
      if (
        area > best.vArea &&
        oracleIsViolation(isLight, hasOpening, compArea, rw, minH, hasTrim)
      ) {
        best.vArea = area;
        best.vW = rw;
        best.vH = minH;
      }
    }
  }
};

const exhaustiveProfileOracle = (
  colHeights: readonly number[],
  isLight: boolean,
  hasOpening: boolean,
  hasTrim: boolean,
): { readonly exceeded: boolean; readonly w: number; readonly h: number } => {
  const maxH = Math.max(...colHeights);
  const compArea = colHeights.reduce((acc, h) => acc + h, 0);
  if (colHeights.length < 4 || maxH < 3 || compArea < (isLight ? 30 : 32)) {
    return { exceeded: false, w: 0, h: 0 };
  }
  const heights = new Int32Array(colHeights.length);
  const best = { vArea: 0, vW: 0, vH: 0, qArea: 0, qW: 0, qH: 0 };
  for (let row = 1; row <= maxH; row += 1) {
    for (let u = 0; u < colHeights.length; u += 1) {
      heights[u] = colHeights[u]! >= row ? heights[u]! + 1 : 0;
    }
    scanOracleRow(heights, isLight, hasOpening, compArea, hasTrim, best);
  }
  return best.vArea > 0
    ? { exceeded: true, w: best.vW, h: best.vH }
    : { exceeded: false, w: best.qW, h: best.qH };
};

const makeProfileWallGrid = (
  colHeights: readonly number[],
  isLight: boolean,
  hasOpening: boolean,
): StructureGrid => {
  const maxH = Math.max(...colHeights);
  const size: readonly [number, number, number] = [colHeights.length + 2, maxH + 2, 4];
  const g = makeGrid(size);
  const mat = isLight ? 'minecraft:white_terracotta' : 'minecraft:stone_bricks';
  for (let i = 0; i < colHeights.length; i += 1) {
    const x = i + 1;
    g.set(x, 0, 1, 'minecraft:cobblestone');
    for (let y = 1; y <= colHeights[i]!; y += 1) {
      g.set(x, y, 1, mat);
      g.set(x, y, 2, 'minecraft:dark_oak_log[axis=y]');
    }
  }
  if (hasOpening) g.set(1, 1, 2, 'minecraft:glass_pane');
  return g.grid;
};

const testMonotonicStackMatchesExhaustiveOracle = (): void => {
  const profiles: readonly (readonly number[])[] = [
    [4, 4, 4, 6, 6, 6, 6, 6, 6],
    [6, 6, 6, 6, 6, 6, 4, 4, 4],
    [5, 5, 5, 5, 5, 5, 5, 5],
    [5, 5, 5, 5, 5, 5, 5, 5, 5],
    [5, 5, 5, 6, 6, 6, 6, 6],
    [3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3],
    [3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3],
    [3, 4, 5, 6, 6, 5, 4, 3, 4, 5, 5, 4],
    [6, 6, 6, 6, 2, 5, 5, 5, 5, 5, 5, 5, 5],
  ];
  for (const profile of profiles) {
    for (const isLight of [false, true]) {
      for (const hasOpening of [false, true]) {
        const grid = makeProfileWallGrid(profile, isLight, hasOpening);
        const lighting = emptyLighting(grid.size);
        for (const hasTrim of [false, true]) {
          const mesh = hasTrim ? { ...emptyMesh, trimCount: 24 } : emptyMesh;
          const gate = gateById(
            evaluateStructureQuality(grid, 0, lighting, mesh, []),
            'max_blank_exterior_wall',
          );
          const expected = exhaustiveProfileOracle(profile, isLight, hasOpening, hasTrim);
          assert.equal(
            gate.passed,
            !expected.exceeded,
            `profile=${profile.join(',')} ${gate.message}`,
          );
          assert.ok(
            gate.message.includes(`${expected.w}x${expected.h}`),
            `expected ${expected.w}x${expected.h}, got: ${gate.message}`,
          );
        }
      }
    }
  }
};

const testWideFlatWallLinearScaling = (): void => {
  const g = makeGrid([96, 26, 6]);
  fillBox(g.set, [1, 0, 1], [94, 0, 4], 'minecraft:cobblestone');
  fillBox(g.set, [1, 1, 1], [94, 24, 4], 'minecraft:white_terracotta');
  fillBox(g.set, [2, 1, 2], [93, 24, 3], 'minecraft:air');
  const t0 = performance.now();
  const rep = evaluateStructureQuality(g.grid, 0, emptyLighting([96, 26, 6]), emptyMesh, []);
  const elapsedMs = performance.now() - t0;
  const gate = gateById(rep, 'max_blank_exterior_wall');
  assert.equal(gate.passed, false);
  assert.ok(gate.message.includes('94x24'), gate.message);
  assert.ok(elapsedMs < 500, `Expected wide 94x24 blankWall scan < 500ms, got ${elapsedMs}ms`);
};

// Disconnected, identically oriented gables share both wall planes.
const testMixedGableCoverage = (): void => {
  const g = makeGrid([23, 10, 8]);
  for (const center of [5, 17]) {
    for (let row = 0; row < 4; row++) {
      const left = center - 4 + row;
      const right = center + 4 - row;
      const y = 4 + row;
      for (let z = 1; z <= 6; z++) {
        g.set(left, y, z, 'minecraft:spruce_stairs[facing=east]');
        g.set(right, y, z, 'minecraft:spruce_stairs[facing=west]');
        if (z === 1 || z === 6)
          fillBox(g.set, [left + 1, y, z], [right - 1, y, z], 'minecraft:white_terracotta');
      }
    }
  }
  const gate = (articulatedGables: StructureBakedMesh['articulatedGables']) =>
    gateById(
      evaluateStructureQuality(
        g.grid,
        0,
        emptyLighting([23, 10, 8]),
        { ...emptyMesh, trimCount: 32, articulatedGables },
        [],
      ),
      'max_blank_exterior_wall',
    );
  const { articulatedGables } = buildStructureBakedMesh(
    testSurfaceCatalog,
    g.grid,
    emptyLighting(g.grid.size),
    {},
  );
  assert.ok(articulatedGables);
  const first = articulatedGables.filter((key) => Number(key.split(':')[3]) < 11);
  const second = articulatedGables.filter((key) => Number(key.split(':')[3]) > 11);
  assert.ok(first.length && second.length);
  for (const covered of [first, second]) {
    const mixed = gate(covered);
    assert.equal(mixed.passed, false);
    assert.match(mixed.message, /gable/i);
  }
  assert.equal(gate([...first, ...second]).passed, true);
};
testMixedGableCoverage();
testMaxBlankExteriorWallGate();
testSteppedComponentFindsQualifyingRect();
testCheckerboardElevationBoundedPerformance();
testBlankUnarticulatedGableTriangleFails();
testMonotonicStackMatchesExhaustiveOracle();
testWideFlatWallLinearScaling();
console.log('ashfox blank exterior wall audit test ok');
