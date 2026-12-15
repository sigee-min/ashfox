import { testStructureCatalog } from '../support/look';
import { cell } from '../support/blocks';
import { publishReadonly } from '../../src/readonlyBuffer';
import assert from 'node:assert/strict';
import { analyzeEnclosure } from '../../src/audit/structure/enclosure';
import { buildPaletteMeta } from '../../src/audit/structure/paletteMeta';
import { analyzeRoofWatertightness } from '../../src/audit/structure/watertight';
import {
  evaluateStructureQuality,
  type StructureGrid,
  type StructureProduct,
} from '../../src/index';

type StructureBakedMesh = StructureProduct['bakedMesh'];
type StructureLightingField = StructureProduct['lighting'];

const makeGrid = (
  size: readonly [number, number, number],
  overrides: Partial<StructureGrid> = {},
) => {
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
    id: 'watertight_audit_test',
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
    roofCount: 1,
    dormerCount: 0,
    chimneyCount: 0,
    semanticStats: {
      roomCount: 0,
      facadeCount: 0,
      stairCount: 0,
      weatheringCount: 0,
      rawSetCount: 0,
    },
    ...overrides,
  };
  return { grid, set };
};

const emptyLighting = (size: readonly [number, number, number]): StructureLightingField => {
  const vol = size[0] * size[1] * size[2];
  return {
    size,
    sky: new Uint8Array(vol),
  };
};

const emptyMesh: StructureBakedMesh = {
  batches: [],
  textures: {},
  instances: [],
  rawFaceCount: 0,
  mergedQuadCount: 0,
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

const buildValleyFixture = (
  mode: 'clean' | 'unmitered' | 'unbacked' | 'buried' | 'ridge_pocket',
) => {
  const g = makeGrid([11, 10, 11]);
  fillBox(g.set, [1, 0, 1], [9, 0, 9], 'minecraft:cobblestone');
  fillBox(g.set, [1, 1, 1], [9, 4, 9], 'minecraft:stone_bricks');
  fillBox(g.set, [2, 1, 2], [8, 4, 8], 'minecraft:air');
  g.set(5, 1, 9, 'minecraft:oak_door[facing=north,half=lower,hinge=left,open=false]');
  g.set(5, 2, 9, 'minecraft:oak_door[facing=north,half=upper,hinge=left,open=false]');
  g.set(5, 1, 5, 'minecraft:torch');
  fillBox(g.set, [1, 5, 1], [9, 5, 9], 'minecraft:spruce_planks');

  // Roof deck at y=6..7 with an orthogonal valley junction at (5, 7, 5).
  fillBox(g.set, [1, 6, 1], [9, 6, 9], 'minecraft:spruce_planks');
  fillBox(g.set, [5, 7, 1], [9, 7, 5], 'minecraft:spruce_planks');
  g.set(4, 7, 5, 'minecraft:spruce_stairs[facing=north,half=bottom,shape=straight]');
  g.set(5, 7, 6, 'minecraft:spruce_stairs[facing=east,half=bottom,shape=straight]');
  g.set(6, 7, 5, 'minecraft:spruce_planks');
  g.set(5, 7, 5, 'minecraft:spruce_stairs[facing=north,half=bottom,shape=inner_right]');

  if (mode === 'unmitered') {
    g.set(5, 7, 5, 'minecraft:spruce_stairs[facing=north,half=bottom,shape=straight]');
  } else if (mode === 'unbacked') {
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

const gate = (rep: ReturnType<typeof evaluateStructureQuality>) =>
  rep.hardGates.find((g) => g.id === 'roof_watertight')!;

// Observe both hot-loop inputs without introducing production instrumentation.
const observeRoofScan = (grid: StructureGrid, interiorMask: Uint8Array, topCoverY: Int16Array) => {
  const paletteMeta = buildPaletteMeta(grid.states);
  let roomReads = 0;
  let stateReads = 0;
  const observed: StructureGrid = {
    ...grid,
    get rooms() {
      roomReads += 1;
      return grid.rooms;
    },
    get states() {
      stateReads += 1;
      return grid.states;
    },
  };
  const result = analyzeRoofWatertightness(observed, paletteMeta, interiorMask, topCoverY);
  assert.equal(stateReads, 0, 'roof scan must use only the predecoded palette');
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

const testWatertightAuditGate = (): void => {
  const clean = buildValleyFixture('clean');
  const cleanRep = evaluateStructureQuality(
    clean.grid,
    0,
    emptyLighting([11, 10, 11]),
    emptyMesh,
    [],
  );
  assert.equal(gate(cleanRep).passed, true, JSON.stringify(gate(cleanRep)));
  assert.deepEqual(gate(cleanRep).targets, []);
  assert.equal(gate(cleanRep).suggestedFix, undefined);

  for (const badMode of ['unmitered', 'unbacked', 'buried', 'ridge_pocket'] as const) {
    const bad = buildValleyFixture(badMode);
    const badRep = evaluateStructureQuality(
      bad.grid,
      0,
      emptyLighting([11, 10, 11]),
      emptyMesh,
      [],
    );
    const wg = gate(badRep);
    const expected = expectedFixes[badMode];
    assert.equal(wg.passed, false, `Expected roof_watertight failure for ${badMode}`);
    assert.equal(wg.message, 'Detected 1 open diagonal valley gap(s) at roof stair intersections.');
    assert.deepEqual(wg.targets, [expected.target], badMode);
    assert.deepEqual(wg.suggestedFix, expected, badMode);

    const { interiorMask, topCoverY } = analyzeEnclosure(
      bad.grid,
      buildPaletteMeta(bad.grid.states),
    );
    assert.deepEqual(observeRoofScan(bad.grid, interiorMask, topCoverY).result, {
      leakCount: 1,
      leakTargets: [expected.target],
      suggestedFix: expected,
    });
  }
};

const testRoomCandidateFiltering = (): void => {
  const [w, h, d] = [24, 7, 12] as const;
  const g = makeGrid([w, h, d], {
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
  // Both empty representations, and occupied non-roof cells, are present.
  fillBox(g.set, [1, 1, 5], [22, 1, 10], 'minecraft:stone_bricks');
  fillBox(g.set, [1, 3, 5], [22, 3, 10], 'minecraft:air');
  const interiorMask = new Uint8Array(w * h * d);
  const topCoverY = new Int16Array(w * d).fill(-1);
  assert.deepEqual(observeRoofScan(g.grid, interiorMask, topCoverY), {
    roomReads: 0,
    result: { leakCount: 0, leakTargets: [] },
  });

  // Every pair would report one buried gap unless its base is masked or
  // strictly interior to a room. Omitted stair properties exercise defaults.
  const pairs = [
    [0, 1, 0], // grid edge
    [3, 2, 3], // rectangular interior
    [1, 2, 3], // rectangular perimeter
    [5, 4, 5], // room ceiling
    [16, 2, 5], // octagonal interior
    [12, 2, 1], // outside chamfer
    [13, 2, 2], // chamfer perimeter
    [23, 2, 11], // enclosure-masked base
    [8, 0, 8], // bottom grid layer (not scanned)
  ] as const;
  for (const [x, y, z] of pairs) {
    g.set(x, y, z, 'minecraft:spruce_stairs');
    g.set(x, y + 1, z, 'minecraft:spruce_stairs[facing=east,half=bottom,shape=straight]');
  }
  interiorMask[(2 * d + 11) * w + 23] = 1;

  const { roomReads, result } = observeRoofScan(g.grid, interiorMask, topCoverY);
  assert.equal(roomReads, pairs.length * 2 - 2, 'only unmasked roof candidates consult rooms');
  assert.deepEqual(result, {
    leakCount: 5,
    leakTargets: ['valley(0,1,0)', 'valley(12,2,1)', 'valley(13,2,2)', 'valley(1,2,3)'],
    suggestedFix: {
      target: 'valley(0,1,0)',
      field: 'roof_pitch',
      delta: [0, 2, 0],
      hint: 'Remove buried orthogonal roof block above stair at voxel (0, 2, 0) or raise stair at (0, 1, 0).',
    },
  });
};

const testTopRoofShapes = (): void => {
  const ridge = buildValleyFixture('ridge_pocket');
  ridge.set(3, 8, 5, 'minecraft:spruce_slab[type=top]');
  const ridgeEnc = analyzeEnclosure(ridge.grid, buildPaletteMeta(ridge.grid.states));
  assert.deepEqual(observeRoofScan(ridge.grid, ridgeEnc.interiorMask, ridgeEnc.topCoverY).result, {
    leakCount: 0,
    leakTargets: [],
  });

  const buried = buildValleyFixture('buried');
  buried.set(6, 8, 5, 'minecraft:spruce_stairs[facing=east,half=top,shape=straight]');
  const buriedEnc = analyzeEnclosure(buried.grid, buildPaletteMeta(buried.grid.states));
  assert.deepEqual(
    observeRoofScan(buried.grid, buriedEnc.interiorMask, buriedEnc.topCoverY).result,
    {
      leakCount: 0,
      leakTargets: [],
    },
  );
};

const testBuriedSlabNeighbor = (): void => {
  const g = makeGrid([4, 5, 4]);
  g.set(1, 1, 1, 'minecraft:spruce_stairs');
  g.set(1, 2, 1, 'minecraft:spruce_slab[type=bottom]');
  g.set(2, 2, 1, 'minecraft:spruce_stairs[facing=east]');
  const interiorMask = new Uint8Array(80);
  const topCoverY = new Int16Array(16).fill(-1);
  assert.deepEqual(observeRoofScan(g.grid, interiorMask, topCoverY).result, {
    leakCount: 1,
    leakTargets: ['valley(1,1,1)'],
    suggestedFix: {
      target: 'valley(1,1,1)',
      field: 'roof_pitch',
      delta: [1, 2, 1],
      hint: 'Remove buried orthogonal roof block above stair at voxel (1, 2, 1) or raise stair at (1, 1, 1).',
    },
  });

  // The same-level stair takes precedence over the one above it, even when
  // the same-level stair is top-half and therefore not a buried-gap witness.
  g.set(2, 1, 1, 'minecraft:spruce_stairs[facing=east,half=top]');
  assert.deepEqual(observeRoofScan(g.grid, interiorMask, topCoverY).result, {
    leakCount: 0,
    leakTargets: [],
  });
};

const testTopStairBacking = (): void => {
  const g = makeGrid([5, 5, 5]);
  g.set(2, 2, 2, 'minecraft:spruce_stairs[shape=inner_right]');
  g.set(1, 2, 2, 'minecraft:stone_bricks');
  g.set(2, 1, 2, 'minecraft:spruce_stairs[half=top]');
  const interiorMask = new Uint8Array(125);
  const topCoverY = new Int16Array(25).fill(-1);
  topCoverY[2 * 5 + 1] = 2;
  topCoverY[2 * 5 + 2] = 2;
  assert.deepEqual(observeRoofScan(g.grid, interiorMask, topCoverY).result, {
    leakCount: 0,
    leakTargets: [],
  });

  // A bottom-half backing stair does not suppress an open-sky pocket.
  g.set(2, 1, 2, 'minecraft:spruce_stairs[half=bottom]');
  assert.deepEqual(observeRoofScan(g.grid, interiorMask, topCoverY).result, {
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

testWatertightAuditGate();
testRoomCandidateFiltering();
testTopRoofShapes();
testBuriedSlabNeighbor();
testTopStairBacking();
console.log('ashfox roof watertightness audit gate tests ok');
