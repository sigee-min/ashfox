import assert from 'node:assert/strict';
import { analyzeEnclosure } from '../../src/audit/structure/enclosure';
import { buildPaletteMeta } from '../../src/audit/structure/paletteMeta';
import { analyzeRoofWatertightness } from '../../src/audit/structure/watertight';
import {
  buildStructureBakedMesh,
  evaluateStructureQuality,
  type StructureGrid,
} from '../../src/index';
import { testSurfaceCatalog } from '../support/look';
import {
  emptyLighting,
  emptyMesh,
  fillBox,
  makeStructureGrid as makeGrid,
  structureGate as gateById,
  type StructureBakedMesh,
} from './harness';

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
// Roof watertightness audit gate, suggestedFix contract, room filtering, and top-half backing.
const testRoofWatertightness = (): void => {
  const roofGrid = (
    size: readonly [number, number, number],
    overrides: Partial<StructureGrid> = {},
  ) => makeGrid(size, { id: 'watertight_audit_test', roofCount: 1, ...overrides });
  const buildValley = (mode: 'clean' | 'unmitered' | 'unbacked' | 'buried' | 'ridge_pocket') => {
    const g = roofGrid([11, 10, 11]);
    fillBox(g.set, [1, 0, 1], [9, 0, 9], 'minecraft:cobblestone');
    fillBox(g.set, [1, 1, 1], [9, 4, 9], 'minecraft:stone_bricks');
    fillBox(g.set, [2, 1, 2], [8, 4, 8], 'minecraft:air');
    g.set(5, 1, 9, 'minecraft:oak_door[facing=north,half=lower,hinge=left,open=false]');
    g.set(5, 2, 9, 'minecraft:oak_door[facing=north,half=upper,hinge=left,open=false]');
    g.set(5, 1, 5, 'minecraft:torch');
    fillBox(g.set, [1, 5, 1], [9, 6, 9], 'minecraft:spruce_planks');
    fillBox(g.set, [5, 7, 1], [9, 7, 5], 'minecraft:spruce_planks');
    g.set(4, 7, 5, 'minecraft:spruce_stairs[facing=north,half=bottom,shape=straight]');
    g.set(5, 7, 6, 'minecraft:spruce_stairs[facing=east,half=bottom,shape=straight]');
    g.set(6, 7, 5, 'minecraft:spruce_planks');
    g.set(5, 7, 5, 'minecraft:spruce_stairs[facing=north,half=bottom,shape=inner_right]');
    if (mode === 'unmitered')
      g.set(5, 7, 5, 'minecraft:spruce_stairs[facing=north,half=bottom,shape=straight]');
    else if (mode === 'unbacked') {
      g.set(5, 6, 5, 'minecraft:air');
      g.set(4, 6, 5, 'minecraft:air');
    } else if (mode === 'buried') {
      g.set(6, 7, 5, 'minecraft:spruce_stairs[facing=north,half=bottom,shape=straight]');
      g.set(6, 8, 5, 'minecraft:spruce_stairs[facing=east,half=bottom,shape=straight]');
    } else if (mode === 'ridge_pocket') {
      g.set(3, 8, 5, 'minecraft:spruce_slab[type=bottom]');
      g.set(3, 7, 5, 'minecraft:air');
      g.set(3, 7, 4, 'minecraft:spruce_stairs[facing=south,half=bottom,shape=straight]');
      g.set(3, 7, 6, 'minecraft:spruce_stairs[facing=north,half=bottom,shape=straight]');
      g.set(4, 8, 5, 'minecraft:air');
      g.set(4, 7, 5, 'minecraft:air');
      g.set(6, 8, 5, 'minecraft:spruce_stairs[facing=east,half=bottom,shape=straight]');
    }
    return g;
  };
  const observe = (grid: StructureGrid, interiorMask: Uint8Array, topCoverY: Int16Array) => {
    const paletteMeta = buildPaletteMeta(grid.states);
    let roomReads = 0;
    let stateReads = 0;
    const result = analyzeRoofWatertightness(
      {
        ...grid,
        get rooms() {
          roomReads += 1;
          return grid.rooms;
        },
        get states() {
          stateReads += 1;
          return grid.states;
        },
      },
      paletteMeta,
      interiorMask,
      topCoverY,
    );
    assert.equal(stateReads, 0, 'roof scan must use only predecoded palette');
    return { result, roomReads };
  };
  const expectedFixes = {
    unmitered: {
      target: 'valley(5,7,5)',
      field: 'stair_shape',
      delta: [5, 7, 5],
      hint: 'Miter valley stair at voxel (5, 7, 5) with shape=inner_left or shape=inner_right.',
    },
    unbacked: {
      target: 'valley(5,7,5)',
      field: 'rafter_backing',
      delta: [5, 6, 5],
      hint: 'Place solid rafter backing block under valley stair at voxel (5, 6, 5).',
    },
    buried: {
      target: 'valley(6,7,5)',
      field: 'roof_pitch',
      delta: [6, 8, 5],
      hint: 'Remove buried orthogonal roof block above stair at voxel (6, 8, 5) or raise stair at (6, 7, 5).',
    },
    ridge_pocket: {
      target: 'valley(3,8,5)',
      field: 'ridge_cap',
      delta: [4, 8, 5],
      hint: 'Fill open ridge pocket gap at voxel (4, 8, 5) adjacent to slab (3, 8, 5).',
    },
  };
  const cleanRep = evaluateStructureQuality(
    buildValley('clean').grid,
    0,
    emptyLighting([11, 10, 11]),
    emptyMesh,
    [],
  );
  const cleanGate = gateById(cleanRep, 'roof_watertight');
  assert.equal(cleanGate.passed, true);
  assert.deepEqual(cleanGate.targets, []);
  assert.equal(cleanGate.suggestedFix, undefined);

  for (const mode of ['unmitered', 'unbacked', 'buried', 'ridge_pocket'] as const) {
    const bad = buildValley(mode);
    const badRep = evaluateStructureQuality(
      bad.grid,
      0,
      emptyLighting([11, 10, 11]),
      emptyMesh,
      [],
    );
    const wg = gateById(badRep, 'roof_watertight');
    const exp = expectedFixes[mode];
    assert.equal(wg.passed, false, mode);
    assert.equal(wg.message, 'Detected 1 open diagonal valley gap(s) at roof stair intersections.');
    assert.deepEqual(wg.targets, [exp.target], mode);
    assert.deepEqual(wg.suggestedFix, exp, mode);
    assert.deepEqual(
      badRep.topDeductions.find((d) => d.metricId === 'gate.roof_watertight')?.suggestedFix,
      exp,
    );
    const enc = analyzeEnclosure(bad.grid, buildPaletteMeta(bad.grid.states));
    assert.deepEqual(observe(bad.grid, enc.interiorMask, enc.topCoverY).result, {
      leakCount: 1,
      leakTargets: [exp.target],
      suggestedFix: exp,
    });
  }

  // Room candidate filtering (rect + octagon + masked + bottom layer).
  const [w, h, d] = [24, 7, 12] as const;
  const rg = roofGrid([w, h, d], {
    rooms: [
      {
        name: 'hall',
        kind: 'living',
        enclosed: true,
        acousticSpace: 'timber_room',
        from: [1, 1, 1],
        to: [10, 4, 10],
      },
      {
        name: 'tower',
        kind: 'tower',
        enclosed: true,
        acousticSpace: 'timber_room',
        shape: 'octagon',
        from: [12, 1, 1],
        to: [21, 4, 10],
      },
    ],
  });
  fillBox(rg.set, [1, 1, 5], [22, 1, 10], 'minecraft:stone_bricks');
  fillBox(rg.set, [1, 3, 5], [22, 3, 10], 'minecraft:air');
  const iMask = new Uint8Array(w * h * d);
  const topY = new Int16Array(w * d).fill(-1);
  assert.deepEqual(observe(rg.grid, iMask, topY), {
    roomReads: 0,
    result: { leakCount: 0, leakTargets: [] },
  });
  const pairs = [
    [0, 1, 0],
    [3, 2, 3],
    [1, 2, 3],
    [5, 4, 5],
    [16, 2, 5],
    [12, 2, 1],
    [13, 2, 2],
    [23, 2, 11],
    [8, 0, 8],
  ] as const;
  for (const [x, y, z] of pairs) {
    rg.set(x, y, z, 'minecraft:spruce_stairs');
    rg.set(x, y + 1, z, 'minecraft:spruce_stairs[facing=east,half=bottom,shape=straight]');
  }
  iMask[(2 * d + 11) * w + 23] = 1;
  const filtered = observe(rg.grid, iMask, topY);
  assert.equal(filtered.roomReads, pairs.length * 2 - 2);
  assert.deepEqual(filtered.result, {
    leakCount: 5,
    leakTargets: ['valley(0,1,0)', 'valley(12,2,1)', 'valley(13,2,2)', 'valley(1,2,3)'],
    suggestedFix: {
      target: 'valley(0,1,0)',
      field: 'roof_pitch',
      delta: [0, 2, 0],
      hint: 'Remove buried orthogonal roof block above stair at voxel (0, 2, 0) or raise stair at (0, 1, 0).',
    },
  });

  // Top roof shapes, buried slab neighbor, and top-half stair backing.
  const ridge = buildValley('ridge_pocket');
  ridge.set(3, 8, 5, 'minecraft:spruce_slab[type=top]');
  const rEnc = analyzeEnclosure(ridge.grid, buildPaletteMeta(ridge.grid.states));
  assert.deepEqual(observe(ridge.grid, rEnc.interiorMask, rEnc.topCoverY).result, {
    leakCount: 0,
    leakTargets: [],
  });
  const buried = buildValley('buried');
  buried.set(6, 8, 5, 'minecraft:spruce_stairs[facing=east,half=top,shape=straight]');
  const bEnc = analyzeEnclosure(buried.grid, buildPaletteMeta(buried.grid.states));
  assert.deepEqual(observe(buried.grid, bEnc.interiorMask, bEnc.topCoverY).result, {
    leakCount: 0,
    leakTargets: [],
  });

  const sg = roofGrid([4, 5, 4]);
  sg.set(1, 1, 1, 'minecraft:spruce_stairs');
  sg.set(1, 2, 1, 'minecraft:spruce_slab[type=bottom]');
  sg.set(2, 2, 1, 'minecraft:spruce_stairs[facing=east]');
  assert.deepEqual(observe(sg.grid, new Uint8Array(80), new Int16Array(16).fill(-1)).result, {
    leakCount: 1,
    leakTargets: ['valley(1,1,1)'],
    suggestedFix: {
      target: 'valley(1,1,1)',
      field: 'roof_pitch',
      delta: [1, 2, 1],
      hint: 'Remove buried orthogonal roof block above stair at voxel (1, 2, 1) or raise stair at (1, 1, 1).',
    },
  });
  sg.set(2, 1, 1, 'minecraft:spruce_stairs[facing=east,half=top]');
  assert.deepEqual(observe(sg.grid, new Uint8Array(80), new Int16Array(16).fill(-1)).result, {
    leakCount: 0,
    leakTargets: [],
  });

  const bg = roofGrid([5, 5, 5]);
  bg.set(2, 2, 2, 'minecraft:spruce_stairs[shape=inner_right]');
  bg.set(1, 2, 2, 'minecraft:stone_bricks');
  bg.set(2, 1, 2, 'minecraft:spruce_stairs[half=top]');
  const bTop = new Int16Array(25).fill(-1);
  bTop[2 * 5 + 1] = 2;
  bTop[2 * 5 + 2] = 2;
  assert.deepEqual(observe(bg.grid, new Uint8Array(125), bTop).result, {
    leakCount: 0,
    leakTargets: [],
  });
  bg.set(2, 1, 2, 'minecraft:spruce_stairs[half=bottom]');
  assert.deepEqual(observe(bg.grid, new Uint8Array(125), bTop).result, {
    leakCount: 1,
    leakTargets: ['valley(2,2,2)'],
    suggestedFix: {
      target: 'valley(2,2,2)',
      field: 'rafter_backing',
      delta: [2, 1, 2],
      hint: 'Place solid rafter backing block under valley stair at voxel (2, 1, 2).',
    },
  });
};

testMixedGableCoverage();
testMaxBlankExteriorWallGate();
testSteppedComponentFindsQualifyingRect();
testCheckerboardElevationBoundedPerformance();
testBlankUnarticulatedGableTriangleFails();
testMonotonicStackMatchesExhaustiveOracle();
testWideFlatWallLinearScaling();
testRoofWatertightness();
console.log('ashfox blank exterior wall and roof watertightness audit tests ok');
