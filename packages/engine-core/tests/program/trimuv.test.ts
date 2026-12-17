import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import type { StructureGrid, StructureLightingField } from '../../src/compiler/structure/contract';
import {
  BatchStore,
  type BatchDraft,
  type MeshCtx,
  type NonFullScratch,
} from '../../src/compiler/structure/mesh/batch';
import { cacheBlockState } from '../../src/compiler/structure/mesh/faceTexture';
import { describeBlockState } from '../../src/compiler/structure/tiles/blocks';
import { emitArchitecturalTrims } from '../../src/compiler/structure/trim/trim';
import { DIR_BIT, emitStructureTrimBox } from '../../src/compiler/structure/trim/trimEaves';
import {
  TrimProfileRegistry,
  resolveTrimProfile,
} from '../../src/compiler/structure/trim/trimProfile';
import { compileDirectoryWorkspace } from '../../src/index';
import { MAX_STRUCTURE_DIM } from '../../src/project/structure/contract';
import { STD_LOOK_LIBRARY, testStructureCatalog, testSurfaceCatalog } from '../support/look';
import { registerTest } from '../support/pending';
import { compileStruct } from './structfixture';

const makeMeshCtx = (grid: StructureGrid, lighting: StructureLightingField): MeshCtx => ({
  grid,
  descriptors: grid.states.map(describeBlockState),
  parsedStates: grid.states.map(cacheBlockState),
  lighting,
  maxY: grid.size[1],
  batches: new BatchStore(),
});
const makeScratch = (): NonFullScratch => ({
  from: [0, 0, 0],
  to: [0, 0, 0],
  uvs: new Array(8),
  colors: new Array(12).fill(1),
});
const emitTrimBatches = (grid: StructureGrid, lighting: StructureLightingField): BatchStore => {
  const ctx = makeMeshCtx(grid, lighting);
  emitArchitecturalTrims(ctx, makeScratch());
  return ctx.batches;
};

const compileTrimRoom = () => {
  const dir = path.resolve(__dirname, '../support/interior');
  const pkg = (name: string, root: string, entry: string) => ({
    name,
    root,
    manifest: {
      format: 'ashfox-package',
      version: 1,
      entries: [{ name: entry, path: `${entry}.ashfox` }],
      modules: [],
      dependencies: [],
    },
  });
  const cfg = JSON.stringify({
    format: 'ashfox-workspace',
    version: 1,
    name: 'room-trim-check',
    packages: [
      pkg('structures', 'assets/structures', 'trim_room'),
      pkg('props', 'assets/models', 'test_plinth'),
    ],
    include: ['assets/**/*.ashfox'],
    ignore: [],
    build: { directory: 'build' },
    exports: [],
  });
  const files = ['assets/structures/trim_room.ashfox', 'assets/models/test_plinth.ashfox'].map(
    (p) => ({ path: p, source: fs.readFileSync(path.join(dir, p), 'utf8') }),
  );
  const res = compileDirectoryWorkspace(cfg, files, STD_LOOK_LIBRARY);
  if (!res.ok) throw new Error(res.diagnostics.map((d) => d.message).join('\n'));
  const room = res.products.find(
    (p): p is Extract<typeof p, { kind: 'structure' }> =>
      p.kind === 'structure' && p.entry.entryName === 'trim_room',
  );
  assert.ok(room, 'expected compiled room structure');
  return room.structure;
};

const TWO_STORY_RUSTIC_SRC = `ashfox 1
structure trim_uv_house {
  density = 2; seed = 17; size = (15b, 16b, 15b);
  palette {
    wall = white_terracotta; frame = oak_log(axis = y); floor = oak_planks; glass = glass_pane;
    stair = dark_oak_stairs; ridge = dark_oak_slab(type = bottom);
    door = oak_door(facing = north, half = lower, hinge = left, open = false);
  }
  floor f0 {
    at = 0b; height = 5b;
    room hall { from = (2b, 2b); size = (11b, 11b); kind = living; plinth = frame; floor = floor; wall = wall; frame = frame; ceiling = floor; interior { dna { arch = rustic; } } }
    facade hall.south { door { at = center; size = (1b, 2b); block = door; } }
  }
  floor f1 {
    at = 5b; height = 4b;
    room upper { from = (2b, 2b); size = (11b, 11b); kind = bedroom; floor = floor; wall = wall; frame = frame; ceiling = floor; interior { dna { arch = rustic; } } }
    facade upper.north { window { at = center; size = (2b, 2b); y_offset = 1b; glass = glass; } }
    facade upper.south { window { at = center; size = (2b, 2b); y_offset = 1b; glass = glass; } }
    facade upper.east { window { at = center; size = (2b, 2b); y_offset = 1b; glass = glass; } }
    facade upper.west { window { at = center; size = (2b, 2b); y_offset = 1b; glass = glass; } }
  }
  roof { on = upper; style = gable; axis = x; overhang = 1b; stair = stair; trim = frame; ridge = ridge; gable = wall; }
}`;

const quadBounds = (pos: ArrayLike<number>, pBase: number, ox = 0, oz = 0) => {
  let [minX, maxX, minY, maxY, minZ, maxZ] = [
    Infinity,
    -Infinity,
    Infinity,
    -Infinity,
    Infinity,
    -Infinity,
  ];
  for (let c = 0; c < 4; c += 1) {
    const [gx, gy, gz] = [
      pos[pBase + c * 3]! + ox,
      pos[pBase + c * 3 + 1]!,
      pos[pBase + c * 3 + 2]! + oz,
    ];
    [minX, maxX, minY, maxY, minZ, maxZ] = [
      Math.min(minX, gx),
      Math.max(maxX, gx),
      Math.min(minY, gy),
      Math.max(maxY, gy),
      Math.min(minZ, gz),
      Math.max(maxZ, gz),
    ];
  }
  return [minX, maxX, minY, maxY, minZ, maxZ] as const;
};

const assertFlowerBoxesFlush = (grid: StructureGrid, batches: BatchStore, label: string): void => {
  const fb = [...batches.batches.values()].find((b) => b.tileId === 'flower_box');
  assert.ok(fb && fb.positions.length > 0, `${label}: expected flower_box trim batch`);
  const pos = fb.positions.toArray();
  const [hw, hd] = [grid.size[0] / 2, grid.size[2] / 2];
  const windows = grid.openings.filter((o) => o.kind === 'window');
  let [minWallGap, maxOutward] = [Infinity, -Infinity];
  for (let q = 0; q < pos.length / 12; q += 1) {
    const [minX, maxX, minY, maxY, minZ, maxZ] = quadBounds(pos, q * 12, hw, hd);
    const host = windows.find((op) => {
      if (minY < op.from[1] - 1.01 || maxY > op.from[1] + 0.01) return false;
      if (op.wall === 'north' || op.wall === 'south') {
        const wz = op.wall === 'north' ? op.from[2] : op.from[2] + 1;
        return maxX >= op.from[0] && minX <= op.to[0] + 1 && maxZ >= wz - 1.6 && minZ <= wz + 1.6;
      }
      const wx = op.wall === 'west' ? op.from[0] : op.from[0] + 1;
      return maxZ >= op.from[2] && minZ <= op.to[2] + 1 && maxX >= wx - 1.6 && minX <= wx + 1.6;
    });
    assert.ok(host, `${label}: flower_box quad missing host window`);
    const [qOutMin, qOutMax] =
      host.wall === 'north'
        ? [host.from[2] - maxZ, host.from[2] - minZ]
        : host.wall === 'south'
          ? [minZ - (host.from[2] + 1), maxZ - (host.from[2] + 1)]
          : host.wall === 'west'
            ? [host.from[0] - maxX, host.from[0] - minX]
            : [minX - (host.from[0] + 1), maxX - (host.from[0] + 1)];
    minWallGap = Math.min(minWallGap, qOutMin);
    maxOutward = Math.max(maxOutward, qOutMax);
    assert.ok(qOutMax <= 0.55, `${label}: flower_box floated ${qOutMax.toFixed(3)}m`);
  }
  assert.ok(Math.abs(minWallGap) < 1e-6 && maxOutward > 0.2 && maxOutward <= 0.55);
};

const assertBatchUvsOneToOne = (batch: BatchDraft): void => {
  const [pos, nrm, uvs] = [batch.positions.toArray(), batch.normals.toArray(), batch.uvs.toArray()];
  for (let i = 0; i < uvs.length; i += 1) {
    assert.ok(uvs[i]! >= 0 && uvs[i]! <= 1, `${batch.tileId} UV out of [0,1]: ${uvs[i]}`);
  }
  for (let q = 0; q < pos.length / 12; q += 1) {
    const [pBase, uBase] = [q * 12, q * 8];
    const [nx, ny] = [Math.abs(nrm[pBase]!), Math.abs(nrm[pBase + 1]!)];
    const [minX, maxX, minY, maxY, minZ, maxZ] = quadBounds(pos, pBase);
    const isAxisEdge = (i: number, j: number) =>
      [0, 1, 2].filter((a) => Math.abs(pos[pBase + j * 3 + a]! - pos[pBase + i * 3 + a]!) < 1e-5)
        .length >= 2;
    const edgeLen = (i: number, j: number) =>
      Math.hypot(
        pos[pBase + j * 3]! - pos[pBase + i * 3]!,
        pos[pBase + j * 3 + 1]! - pos[pBase + i * 3 + 1]!,
        pos[pBase + j * 3 + 2]! - pos[pBase + i * 3 + 2]!,
      );
    const aligned = isAxisEdge(0, 1) && isAxisEdge(1, 2);
    const duWorld = aligned ? (nx > 0.5 ? maxZ - minZ : maxX - minX) : edgeLen(0, 1);
    const dvWorld = aligned ? (ny > 0.5 ? maxZ - minZ : maxY - minY) : edgeLen(1, 2);
    const duUv = Math.abs(uvs[uBase + 2]! - uvs[uBase]!);
    const dvUv = Math.abs(uvs[uBase + 5]! - uvs[uBase + 1]!);
    assert.ok(duWorld <= 1.0001 && dvWorld <= 1.0001, `${batch.tileId} quad exceeded 1.0m`);
    assert.ok(Math.abs(duUv - duWorld) < 1e-5 && Math.abs(dvUv - dvWorld) < 1e-5);
  }
};

const compileHouse = (source = TWO_STORY_RUSTIC_SRC) => compileStruct(source, 'house.ashfox');
const customHeader = (headerDepth: number, arch = 'medieval') => {
  const base = resolveTrimProfile(testStructureCatalog.trim, arch);
  return {
    ...base,
    arch: 'custom',
    slots: {
      ...base.slots,
      opening: { ...base.slots.opening, headerDepth, headerTile: 'custom_header' },
    },
  };
};

const testHeaderDepthAndSouthBoundary = (): void => {
  const valid = { ...customHeader(3.75), arch: 'valid' };
  const halfStep = 8 * Number.EPSILON;
  for (const depth of [NaN, Infinity, -Infinity, 0, -1, 8.001, 1e9, Number.EPSILON, halfStep]) {
    assert.throws(() => new TrimProfileRegistry(testSurfaceCatalog, [valid, customHeader(depth)]), {
      name: 'RangeError',
      message: /custom.*headerDepth/,
    });
  }
  assert.throws(
    () => resolveTrimProfile(testStructureCatalog.trim, 'valid'),
    /Unknown trim profile/,
  );
  assert.throws(
    () => new TrimProfileRegistry(testSurfaceCatalog, [customHeader(1.4, 'scifi')]),
    /header accent/,
  );
  const shallow = customHeader(3.75);
  shallow.slots.canopy = { ...shallow.slots.canopy, projection: 6 };
  assert.throws(() => new TrimProfileRegistry(testSurfaceCatalog, [shallow]), /canopy bracket/);

  const northHouse = compileHouse(TWO_STORY_RUSTIC_SRC.replace('hall.south', 'hall.north'));
  const northDoor = northHouse.grid.openings.find(
    (op) => op.kind === 'door' && op.wall === 'north',
  )!;
  for (const depth of [3.75, 8]) {
    const profile = new TrimProfileRegistry(testSurfaceCatalog, [customHeader(depth)]).get(
      'custom',
    );
    const ctx = makeMeshCtx(
      { ...northHouse.grid, interiors: [], openings: [northDoor] },
      northHouse.lighting,
    );
    emitArchitecturalTrims(ctx, makeScratch(), profile);
    const batch = ctx.batches.get('opaque', 'custom_header');
    const z = batch.positions.toArray().filter((_, i) => i % 3 === 2);
    assert.equal(Math.min(...z), northDoor.from[2] - northHouse.grid.size[2] / 2 - depth / 16);
    assertBatchUvsOneToOne(batch);
  }

  const southHouse = compileHouse();
  const southDoor = southHouse.grid.openings.find(
    (op) => op.kind === 'door' && op.wall === 'south',
  )!;
  const profile = new TrimProfileRegistry(testSurfaceCatalog, [customHeader(halfStep * 2)]).get(
    'custom',
  );
  const ctx = makeMeshCtx(
    { ...southHouse.grid, interiors: [], openings: [southDoor] },
    southHouse.lighting,
  );
  emitArchitecturalTrims(ctx, makeScratch(), profile);
  const x = ctx.batches
    .get('opaque', 'custom_header')
    .positions.toArray()
    .filter((_, i) => i % 3 === 0);
  assert.ok(Math.max(...x) - Math.min(...x) > 1, 'south header must span multiple blocks');
};

const testSubdivisionBudgetAndTrims = (): void => {
  const house = compileHouse();
  const ctx = makeMeshCtx(house.grid, house.lighting);
  const emit = (lo: number, hi: number) =>
    emitStructureTrimBox(
      ctx,
      makeScratch(),
      [2, 5, 12],
      [2, 5, 13],
      { from: [lo, 0, 0], to: [hi, 4, 4] },
      'timber_trim',
      ~DIR_BIT.up,
    );
  const limit = MAX_STRUCTURE_DIM + 2;
  assert.throws(() => emit(0, Infinity), RangeError);
  assert.throws(() => emit(0, 1e9), RangeError);
  assert.throws(() => emit(1, 1 + limit * 16), /budget/);
  assert.throws(() => emit(2 ** 57, 2 ** 57 + 64), /advance/);
  assert.equal(ctx.batches.get('opaque', 'timber_trim').positions.length, 0);
  assert.equal(emit(0, limit * 16), limit);

  const room = compileTrimRoom();
  assertFlowerBoxesFlush(room.grid, emitTrimBatches(room.grid, room.lighting), 'trim_room');
  const batches = emitTrimBatches(house.grid, house.lighting);
  assertFlowerBoxesFlush(house.grid, batches, 'house');
  for (const tile of [
    'timber_trim',
    'stone_bricks',
    'cobblestone',
    'dark_oak_planks',
    'flower_box',
  ]) {
    const batch = [...batches.batches.values()].find((b) => b.tileId === tile);
    assert.ok(batch && batch.positions.length > 0, `expected trim batch ${tile}`);
  }
  for (const batch of batches.batches.values()) assertBatchUvsOneToOne(batch);

  const runCtx = makeMeshCtx(house.grid, house.lighting);
  assert.equal(
    emitStructureTrimBox(
      runCtx,
      makeScratch(),
      [2, 5, 12],
      [2, 5, 13],
      { from: [0, 0, 16], to: [64, 4, 18.5], tileOverride: 'timber_trim' },
      'timber_trim',
      DIR_BIT.north,
    ),
    14,
  );
  assertBatchUvsOneToOne(runCtx.batches.get('opaque', 'timber_trim'));

  // Subdivided trim AO continuity across shared vertices.
  const aoCtx = makeMeshCtx(house.grid, house.lighting);
  emitStructureTrimBox(
    aoCtx,
    makeScratch(),
    [2, 1, 12],
    [2, 1, 13],
    { from: [0, 0, 0], to: [32, 32, 32], tileOverride: 'timber_trim' },
    'timber_trim',
    0,
  );
  const batch = aoCtx.batches.get('opaque', 'timber_trim');
  const [pos, nrm, col] = [
    batch.positions.toArray(),
    batch.normals.toArray(),
    batch.colors.toArray(),
  ];
  const seen = new Map<string, readonly [number, number, number]>();
  let [sharedChecked, minR, maxR] = [0, Infinity, -Infinity];
  for (let i = 0; i < pos.length / 3; i += 1) {
    const [r, g, b] = [col[i * 3]!, col[i * 3 + 1]!, col[i * 3 + 2]!];
    minR = Math.min(minR, r);
    maxR = Math.max(maxR, r);
    const key = [
      Math.round(pos[i * 3]! * 1e4),
      Math.round(pos[i * 3 + 1]! * 1e4),
      Math.round(pos[i * 3 + 2]! * 1e4),
      Math.round(nrm[i * 3]!),
      Math.round(nrm[i * 3 + 1]!),
      Math.round(nrm[i * 3 + 2]!),
    ].join(',');
    const prev = seen.get(key);
    if (prev) {
      sharedChecked += 1;
      assert.ok(
        Math.abs(prev[0] - r) < 1e-6 &&
          Math.abs(prev[1] - g) < 1e-6 &&
          Math.abs(prev[2] - b) < 1e-6,
      );
    } else seen.set(key, [r, g, b]);
  }
  assert.ok(maxR - minR > 0.05 && sharedChecked >= 12);
};

registerTest(
  (async () => {
    testHeaderDepthAndSouthBoundary();
    testSubdivisionBudgetAndTrims();
    console.log('ashfox trim UV and flower box tests ok');
  })(),
);
