import assert from 'node:assert/strict';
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
    dataVersion: 3955,
    density: 2,
    seed: 1,
    size,
    states,
    voxels,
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
      furnishCount: 0,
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
    blockR: new Uint8Array(vol),
    blockG: new Uint8Array(vol),
    blockB: new Uint8Array(vol),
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

const testWatertightAuditGate = (): void => {
  const clean = buildValleyFixture('clean');
  const cleanRep = evaluateStructureQuality(clean.grid, 0, emptyLighting([11, 10, 11]), emptyMesh);
  assert.equal(gate(cleanRep).passed, true, JSON.stringify(gate(cleanRep)));

  for (const badMode of ['unmitered', 'unbacked', 'buried', 'ridge_pocket'] as const) {
    const bad = buildValleyFixture(badMode);
    const badRep = evaluateStructureQuality(bad.grid, 0, emptyLighting([11, 10, 11]), emptyMesh);
    const wg = gate(badRep);
    assert.equal(wg.passed, false, `Expected roof_watertight failure for ${badMode}`);
    assert.ok(wg.targets.length > 0, `Expected targets for ${badMode}`);
  }
};

testWatertightAuditGate();
console.log('ashfox roof watertightness audit gate tests ok');
