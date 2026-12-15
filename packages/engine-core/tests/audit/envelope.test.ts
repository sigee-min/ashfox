// @exclusive-cpu
import { cell, literal } from '../support/blocks';

import { exportStructureNbt } from '../../src/export/minecraft/nbt';
import { testStructureCatalog } from '../support/look';
import { publishReadonly } from '../../src/readonlyBuffer';
import assert from 'node:assert/strict';
import path from 'node:path';
import {
  compileStructureUnits,
  decodeStructureNbt,
  evaluateStructureQuality,
  exportStructureGltfResolved,
  parseStructureSource,
  type StructureGrid,
  type StructureProduct,
} from '../../src/index';
import { analyzeCirculation } from '../../src/audit/structure/circulation';
import { analyzeEnclosure } from '../../src/audit/structure/enclosure';
import { buildPaletteMeta } from '../../src/audit/structure/paletteMeta';
import { evaluateGridStairGates } from '../../src/audit/structure/stairGates';
import { analyzeRoofWatertightness } from '../../src/audit/structure/watertight';
import { classifyRoomCell } from '../../src/compiler/structure/ops/octagon';
import type { IntVec3 } from '../../src/project/structure/contract';
import { showcaseEntryNames, sliceShowcaseWorkspaceCached } from '../support/showcasecache';
import { testStructureSource } from '../support/structuresource';
const validator = require('gltf-validator');
const rel = (owner: string, spec: string): string =>
  path.posix.normalize(path.posix.join(path.posix.dirname(owner), spec));
const emptyMesh: StructureProduct['bakedMesh'] = {
  batches: [],
  textures: {},
  instances: [],
  rawFaceCount: 0,
  mergedQuadCount: 0,
};
const makeLighting = ([w, h, d]: readonly [
  number,
  number,
  number,
]): StructureProduct['lighting'] => ({
  size: [w, h, d],
  sky: new Uint8Array(w * h * d).fill(15),
});
const buildEnvelopeTestGrid = (breached: boolean): StructureGrid => {
  const [w, h, d] = [11, 8, 11] as const;
  const voxels = new Int32Array(w * h * d).fill(-1);
  const states = ['minecraft:air', 'minecraft:oak_planks', 'minecraft:stone_bricks'];
  const set = (x: number, y: number, z: number, s: number) => {
    voxels[(y * d + z) * w + x] = s;
  };
  for (let y = 0; y <= 5; y += 1) {
    for (let z = 1; z <= 9; z += 1) {
      for (let x = 1; x <= 9; x += 1) {
        const edge = y === 0 || y === 5 || x === 1 || x === 9 || z === 1 || z === 9;
        set(x, y, z, edge ? (y === 0 ? 2 : 1) : 0);
      }
    }
  }
  set(5, 1, 9, 2);
  if (breached) set(5, 2, 1, 0);
  return {
    id: 'env_gate_test',
    trim: testStructureCatalog.trim,
    dataVersion: 3955,
    density: 2,
    seed: 1,
    size: [w, h, d],
    get states() {
      return states.map(cell);
    },
    voxels: publishReadonly(voxels),
    customTags: new Array<string | null>(w * h * d).fill(null),
    customPlacements: [],
    floors: [{ name: 'ground', y: 0, height: 5 }],
    rooms: [
      {
        name: 'hall',
        kind: 'living',
        enclosed: true,
        acousticSpace: 'timber_room',
        from: [1, 0, 1],
        to: [9, 5, 9],
      },
    ],
    openings: [],
    sockets: [],
    hasRoofTrim: true,
    roofCount: 1,
    dormerCount: 0,
    chimneyCount: 0,
    semanticStats: {
      roomCount: 1,
      facadeCount: 0,
      stairCount: 0,
      weatheringCount: 0,
      rawSetCount: 0,
    },
  };
};
const testExteriorEnvelopeGate = (): void => {
  const intact = evaluateStructureQuality(
    buildEnvelopeTestGrid(false),
    1,
    makeLighting([11, 8, 11]),
    emptyMesh,
    [],
  );
  assert.equal(intact.hardGates.find((g) => g.id === 'exterior_envelope_integrity')?.passed, true);

  const breached = evaluateStructureQuality(
    buildEnvelopeTestGrid(true),
    1,
    makeLighting([11, 8, 11]),
    emptyMesh,
    [],
  );
  const gate = breached.hardGates.find((g) => g.id === 'exterior_envelope_integrity');
  assert.equal(gate?.passed, false);
  assert.ok(
    gate?.targets.some((t) => t.includes('hall')),
    'breach target must identify room',
  );
};

const testWallThicknessAwareAlcoves = (): void => {
  const thinSrc = `ashfox 1 structure thin_niche { size = (15b, 10b, 15b); palette { oak = "minecraft:oak_planks"; door = "minecraft:oak_door[facing=north,half=lower,hinge=left,open=false]"; } floor f { y = 0b; height = 7b; room r { from = (2b, 2b); size = (11b, 11b); kind = living; floor = oak; wall = oak; ceiling = oak; interior { dna { arch = rustic; } alcove hearth { kind = fireplace; wall = north; at = 2; width = 3; height = 3; } alcove shrine { kind = display; wall = east; at = 2; width = 3; height = 3; } } } facade r.south { door { at = center; width = 1b; height = 2b; block = door; } } } }`;
  const thin = compileStructureUnits(
    testStructureCatalog,
    'thin.ashfox',
    new Map([['thin.ashfox', parseStructureSource(thinSrc, 'thin.ashfox')]]),
    {},
    rel,
  );
  assert.equal(
    thin.audit.hardGates.find((g) => g.id === 'exterior_envelope_integrity')?.passed,
    true,
  );
  const eastBoxes = thin.grid.interiors![0]!.ir.boxes.filter((b) => b.id.startsWith('alc_shrine_'));
  assert.ok(eastBoxes.length >= 3 && eastBoxes.every((b) => b.to_16[0] <= 12 * 16));
  const thickSrc = `ashfox 1 structure thick_alc { size = (15b, 10b, 15b); palette { oak = "minecraft:oak_planks"; door = "minecraft:oak_door[facing=north,half=lower,hinge=left,open=false]"; } box { from = (2b, 0b, 1b); to = (12b, 7b, 1b); block = oak; } floor f { y = 0b; height = 7b; room r { from = (2b, 2b); size = (11b, 11b); kind = living; floor = oak; wall = oak; ceiling = oak; interior { dna { arch = rustic; } alcove hearth { kind = fireplace; wall = north; at = 3; width = 3; height = 3; } } } facade r.south { door { at = center; width = 1b; height = 2b; block = door; } } } }`;
  const thick = compileStructureUnits(
    testStructureCatalog,
    'ta.ashfox',
    new Map([['ta.ashfox', parseStructureSource(thickSrc, 'ta.ashfox')]]),
    {},
    rel,
  );
  const [tw, , td] = thick.grid.size;
  assert.equal(
    literal(thick.grid.states[thick.grid.voxels[(2 * td + 2) * tw + 7]!]!),
    'minecraft:air',
  );
  const nbt = decodeStructureNbt(exportStructureNbt(thick));
  const oakIdx = nbt.palette.findIndex((p) => p.Name === 'minecraft:oak_planks');
  assert.equal(
    nbt.blocks.some(
      (b) => b.pos[0] === 7 && b.pos[1] === 2 && b.pos[2] === 2 && b.state === oakIdx,
    ),
    false,
  );
  const octSrc = `ashfox 1 structure oct_env { size = (11b, 8b, 11b); palette { stone = "minecraft:stone_bricks"; oak = "minecraft:oak_planks"; roof = "minecraft:spruce_stairs"; ridge = "minecraft:spruce_slab[type=bottom]"; door = "minecraft:oak_door[facing=north,half=lower,hinge=left,open=false]"; } floor f { y = 0b; height = 5b; room tower { from = (1b, 1b); size = (9b, 9b); shape = octagon; kind = tower; plinth = stone; floor = oak; wall = stone; ceiling = oak; } facade tower.south { door { at = center; width = 1b; height = 2b; block = door; } } } roof { on = tower; style = hip; pitch = steep; stair = roof; ridge = ridge; } }`;
  const oct = compileStructureUnits(
    testStructureCatalog,
    'oct.ashfox',
    new Map([['oct.ashfox', parseStructureSource(octSrc, 'oct.ashfox')]]),
    {},
    rel,
  );
  assert.equal(
    oct.audit.hardGates.find((g) => g.id === 'exterior_envelope_integrity')?.passed,
    true,
    JSON.stringify(oct.audit.hardGates.find((g) => g.id === 'exterior_envelope_integrity')),
  );
};

const compileFootprint = (
  shape: 'octagon' | 'rect',
  width: number,
  depth: number,
  kind = 'living',
  door = true,
  afterFloor = '',
): StructureGrid => {
  const source = `ashfox 1 structure rooms {
    size = (${width + 5}b, 8b, ${depth + 6}b); origin_y = -1b;
    palette { stone = "minecraft:stone_bricks"; ${door ? 'door = "minecraft:oak_door[facing=north,half=lower,hinge=left,open=false]";' : ''} }
    floor f { y = 0b; height = 5b;
      room r { from = (2b, 3b); size = (${width}b, ${depth}b); shape = ${shape}; kind = ${kind}; floor = stone; wall = stone; ceiling = stone; }
      ${door ? 'facade r.south { door { at = center; width = 1b; height = 2b; block = door; } }' : ''}
    }
    ${afterFloor}
  }`;
  return compileStructureUnits(
    testStructureCatalog,
    'rooms.ashfox',
    new Map([['rooms.ashfox', parseStructureSource(source, 'rooms.ashfox')]]),
    {},
    rel,
  ).grid;
};

const cellIndex = (grid: StructureGrid, x: number, y: number, z: number): number =>
  (y * grid.size[2] + z) * grid.size[0] + x;

const testShellMasks = (grid: StructureGrid, expectedInteriorColumns: number): void => {
  const room = grid.rooms[0]!;
  const [w, h, d] = grid.size;
  const [y0, y1] = [room.from[1], room.to[1]];
  const meta = buildPaletteMeta(grid.states);
  const enc = analyzeEnclosure(grid, meta);
  let interiorColumns = 0;
  for (let z = 0; z < d; z += 1) {
    for (let x = 0; x < w; x += 1) {
      // Use the emitted floor and an uninterrupted wall layer, not the classifier as the oracle.
      const floor = grid.voxels[cellIndex(grid, x, y0, z)]! > 0;
      const inner = floor && grid.voxels[cellIndex(grid, x, y0 + 3, z)]! <= 0;
      if (inner) interiorColumns += 1;
      assert.equal(enc.topCoverY[z * w + x], floor ? y1 : -1, `cover (${x},${z})`);
      for (let y = 0; y < h; y += 1) {
        const inSpan = y > y0 && y < y1;
        const role =
          !floor || y < y0 || y > y1 ? 'outside' : inner && inSpan ? 'interior' : 'perimeter';
        assert.equal(classifyRoomCell(room, x, y, z), role, `role (${x},${y},${z})`);
        assert.equal(enc.interiorMask[cellIndex(grid, x, y, z)], Number(inner && inSpan));
      }
    }
  }
  assert.equal(interiorColumns, expectedInteriorColumns);
  assert.equal(enc.interiorCells, interiorColumns * (y1 - y0 - 1));
  assert.equal(enc.skyLeakCells, 0);
  assert.equal(enc.envelopeBreachCells, 0);
  const circ = analyzeCirculation(grid, meta, enc.interiorMask);
  assert.equal(circ.walkableCells, interiorColumns);
  assert.equal(circ.reachableCells, interiorColumns);
  assert.deepEqual(circ.unreachableRooms, []);
};

const changeVoxels = (
  grid: StructureGrid,
  changes: readonly (readonly [IntVec3, string])[],
): StructureGrid => {
  const voxels = Int32Array.from(grid.voxels);
  const states = grid.states.map(literal);
  for (const [[x, y, z], state] of changes) {
    if (!states.includes(state)) states.push(state);
    voxels[cellIndex(grid, x, y, z)] = states.indexOf(state);
  }
  return { ...grid, states: states.map(cell), voxels: publishReadonly(voxels) };
};

const testRoomLeaks = (grid: StructureGrid, wall: IntVec3, inside: IntVec3): void => {
  const [x, , z] = inside;
  const room = grid.rooms[0]!;
  const breached = changeVoxels(grid, [
    [wall, 'minecraft:air'],
    [[x, room.to[1], z], 'minecraft:air'],
  ]);
  const enc = analyzeEnclosure(breached, buildPaletteMeta(breached.states));
  assert.equal(enc.skyLeakCells, 1);
  assert.deepEqual(enc.leakTargets, [`r(${x},${room.from[1] + 1},${z})`]);
  assert.equal(enc.envelopeBreachCells, 1);
  assert.deepEqual(enc.envelopeBreachTargets, [`r(${wall.join(',')})`]);
};

const testStairApproaches = (grid: StructureGrid): void => {
  const room = grid.rooms[0]!;
  const upper = { ...room, name: 'upper', from: [2, 6, 3] as const, to: [18, 11, 23] as const };
  const entryCells = [
    [3, 2, 4],
    [4, 2, 5],
    [5, 2, 5],
    [6, 6, 6],
  ] as const;
  const exitCells = [
    [3, 7, 4],
    [4, 7, 5],
    [5, 7, 5],
    [6, 11, 6],
  ] as const;
  const result = evaluateGridStairGates(
    {
      ...grid,
      rooms: [room, upper],
      stairs: [
        {
          id: 'steps',
          style: 'straight',
          inRoom: 'r',
          facing: 'south',
          exitFacing: 'south',
          yFrom: 1,
          yTo: 6,
          stepCells: [],
          entryCells,
          exitCells,
        },
      ],
    },
    () => true,
    () => true,
  );
  assert.deepEqual(result.stairEntryBlocked, ['steps@(3,2,4)', 'steps@(4,2,5)', 'steps@(6,6,6)']);
  assert.deepEqual(result.stairExitBlocked, ['steps@(3,7,4)', 'steps@(4,7,5)', 'steps@(6,11,6)']);
};

const testCornerCirculation = (): void => {
  const tower = compileFootprint('octagon', 17, 21, 'living', false);
  const corner = [3, 2, 4] as const;
  const supported = changeVoxels(tower, [[[3, 1, 4], 'minecraft:stone_bricks']]);
  const exterior = {
    ...supported,
    openings: [
      { kind: 'door', room: 'r', wall: 'south', from: [10, 2, 23], to: [10, 3, 23] },
    ] as const,
    stairs: [
      {
        id: 'outside',
        style: 'straight',
        facing: 'south',
        exitFacing: 'south',
        yFrom: 1,
        yTo: 2,
        stepCells: [],
        entryCells: [corner],
        exitCells: [],
      },
    ] as const,
  };
  const meta = buildPaletteMeta(exterior.states);
  const enc = analyzeEnclosure(exterior, meta);
  const circ = analyzeCirculation(exterior, meta, enc.interiorMask);
  assert.deepEqual(
    circ.doorToStairDisconnected,
    [],
    'cut-off corner must seed exterior circulation',
  );
  assert.deepEqual(circ.unreachableRooms, ['r'], 'sealed tower must remain unreachable');

  // A separately declared room in a cut-off corner must not lend its reachable cell to the tower.
  const annex = {
    ...tower.rooms[0]!,
    name: 'annex',
    shape: 'rect' as const,
    to: [4, 6, 5] as const,
  };
  const shared = {
    ...supported,
    rooms: [tower.rooms[0]!, annex],
    sockets: [{ id: 'entry', schema: 'std.entry', position: corner, normal: 'south' }] as const,
  };
  const sharedEnclosure = analyzeEnclosure(shared, meta);
  const sharedCirc = analyzeCirculation(shared, meta, sharedEnclosure.interiorMask);
  assert.deepEqual(sharedCirc.unreachableRooms, ['r']);
  assert.equal(sharedCirc.reachableCells, 1);
};

const testFloorBoundaryCirculation = (shape: 'rect' | 'octagon'): void => {
  const sealed = compileFootprint(shape, 17, 21, 'living', false);
  const room = sealed.rooms[0]!;
  const [x, y, z] = [10, room.from[1], 13];
  const grid = changeVoxels(sealed, [
    [[x, y, z], 'minecraft:air'],
    [[x, y - 1, z], 'minecraft:stone_bricks'],
  ]);
  const meta = buildPaletteMeta(grid.states);
  const enc = analyzeEnclosure(grid, meta);
  const circ = analyzeCirculation(grid, meta, enc.interiorMask);
  // A supported cell in the room's floor opening is not an exterior entrance.
  assert.equal(classifyRoomCell(room, x, y, z), 'perimeter');
  assert.ok(circ.walkableCells > 0);
  assert.equal(circ.reachableCells, 0, shape);
  assert.deepEqual(circ.unreachableRooms, ['r']);
};

const testRoofExclusions = (
  grid: StructureGrid,
  wall: IntVec3,
  inside: IntVec3,
  outside: IntVec3,
): void => {
  const changes = [wall, inside, outside].flatMap(
    ([x, y, z]) =>
      [
        [[x, y, z], 'minecraft:spruce_stairs[facing=north,half=bottom,shape=straight]'],
        [[x, y + 1, z], 'minecraft:spruce_stairs[facing=east,half=bottom,shape=straight]'],
      ] satisfies readonly (readonly [IntVec3, string])[],
  );
  const changed = changeVoxels(grid, changes);
  const meta = buildPaletteMeta(changed.states);
  const enc = analyzeEnclosure(changed, meta);
  const roof = analyzeRoofWatertightness(changed, meta, enc.interiorMask, enc.topCoverY);
  assert.equal(roof.leakCount, 2);
  assert.deepEqual(
    [...roof.leakTargets].sort(),
    [wall, outside].map((p) => `valley(${p.join(',')})`).sort(),
  );
};

const testPartialRoofCoverage = (): void => {
  // 39 uncovered columns leaves 222/261 >= 85%; 40 leaves 221/261 < 85%.
  // All chamfer walls stay intact. Counting them as interior shifts the threshold.
  for (const [width, depth] of [
    [17, 21],
    [21, 17],
  ] as const) {
    for (const holes of [39, 40]) {
      const carve = `carve { from = (7b, 5b, 9b); to = (14b, 5b, 12b); }
        carve { from = (7b, 5b, 13b); to = (${holes === 39 ? 13 : 14}b, 5b, 13b); }`;
      const grid = compileFootprint('octagon', width, depth, 'living', false, carve);
      const room = grid.rooms[0]!;
      const enc = analyzeEnclosure(grid, buildPaletteMeta(grid.states));
      const [w, , d] = grid.size;
      let uncovered = 0;
      for (let z = 0; z < d; z += 1) {
        for (let x = 0; x < w; x += 1) {
          const at = (y: number) => grid.voxels[cellIndex(grid, x, y, z)]!;
          if (at(1) > 0 && at(4) <= 0 && at(6) <= 0) uncovered += 1;
        }
      }
      assert.equal(uncovered, holes);
      assert.equal(room.enclosed, holes === 39);
      assert.equal(enc.interiorCells, holes === 39 ? 261 * 4 : 0);
      assert.equal(enc.skyLeakCells, holes === 39 ? 39 : 0);
    }
  }
};

const testFootprintAudits = (): void => {
  const oct = compileFootprint('octagon', 17, 21);
  const rect = compileFootprint('rect', 17, 21);
  testShellMasks(rect, 285);
  testShellMasks(oct, 261);
  testShellMasks(compileFootprint('octagon', 21, 17), 261);
  testRoomLeaks(rect, [2, 4, 5], [3, 4, 5]);
  testRoomLeaks(oct, [4, 4, 5], [5, 4, 5]);
  testRoomLeaks(oct, [10, 4, 3], [10, 4, 4]);
  testStairApproaches(oct);
  testCornerCirculation();
  testFloorBoundaryCirculation('rect');
  testFloorBoundaryCirculation('octagon');
  testRoofExclusions(oct, [4, 3, 5], [8, 3, 8], [3, 3, 4]);
  testRoofExclusions(rect, [2, 3, 5], [8, 3, 8], [1, 3, 4]);

  const court = compileFootprint('octagon', 17, 21, 'courtyard', false);
  const meta = buildPaletteMeta(court.states);
  const enc = analyzeEnclosure(court, meta);
  assert.equal(enc.interiorCells, 0);
  assert.equal(enc.skyLeakCells, 0);
  assert.equal(enc.roofedInteriorChecked, false);
  assert.equal(analyzeCirculation(court, meta, enc.interiorMask).walkableCells, 0);
};

const SHOWCASE_STRUCTURES = showcaseEntryNames('structures');
const testShowcaseEnvelopesAndGlb = async (): Promise<void> => {
  const ws = sliceShowcaseWorkspaceCached({ structures: SHOWCASE_STRUCTURES });
  for (const name of SHOWCASE_STRUCTURES) {
    const prod = ws.products.find(
      (p): p is Extract<(typeof ws.products)[number], { kind: 'structure' }> =>
        p.kind === 'structure' && p.entry.entryName === name,
    );
    assert.ok(prod, `Missing showcase structure product ${name}`);
    const st = prod.structure;
    const failed = st.audit.hardGates.filter((g) => !g.passed);
    assert.equal(failed.length, 0, `${name} failed hard gates: ${JSON.stringify(failed)}`);
    assert.equal(
      st.audit.hardGates.find((g) => g.id === 'exterior_envelope_integrity')?.passed,
      true,
      `${name} must pass exterior_envelope_integrity`,
    );
    const bundle = await exportStructureGltfResolved(st, name, testStructureSource(name));
    const glb = bundle.files.find((f) => f.path === `${name}.glb`);
    assert.ok(glb?.kind === 'binary', `${name} missing .glb binary`);
    const report = await validator.validateBytes(glb.data);
    assert.equal(
      report.issues.numErrors,
      0,
      `${name} gltf-validator errors: ${JSON.stringify(report.issues.messages)}`,
    );
  }
};

const run = async (): Promise<void> => {
  testExteriorEnvelopeGate();
  testWallThicknessAwareAlcoves();
  testFootprintAudits();
  testPartialRoofCoverage();
  await testShowcaseEnvelopesAndGlb();
  console.log('ashfox exterior envelope integrity and showcase audit tests ok');
};

const pending = run().catch((err) => {
  console.error(err);
  process.exit(1);
});
(
  globalThis as { __ashfoxEngineTestPromises?: Promise<unknown>[] }
).__ashfoxEngineTestPromises?.push(pending);
