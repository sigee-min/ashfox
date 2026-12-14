import { testSurfaceCatalog } from '../support/look';
import { testStructureCatalog } from '../support/look';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  compileDirectoryWorkspace,
  compileStructureUnits,
  parseStructureSource,
  virtualLibrarySpecifierFromPath,
  type DirectoryFile,
  type StructureSourceUnit,
} from '../../src/index';
import {
  BatchStore,
  type BatchDraft,
  type MeshCtx,
  type NonFullScratch,
} from '../../src/compiler/structure/mesh/batch';
import { cacheBlockState } from '../../src/compiler/structure/mesh/faceTexture';
import { describeBlockState } from '../../src/compiler/structure/tiles/blocks';
import { emitArchitecturalTrims } from '../../src/compiler/structure/trim/trim';
import { MAX_STRUCTURE_DIM } from '../../src/project/structure/contract';
import {
  TrimProfileRegistry,
  resolveTrimProfile,
} from '../../src/compiler/structure/trim/trimProfile';
import { DIR_BIT, emitStructureTrimBox } from '../../src/compiler/structure/trim/trimEaves';
import type { StructureGrid, StructureLightingField } from '../../src/compiler/structure/contract';
const REPO_ROOT = path.resolve(__dirname, '../../../..');
const loadStdLibs = (
  dir = path.join(REPO_ROOT, 'packages/library/std'),
  rel = '',
  out = new Map<string, string>(),
): Map<string, string> => {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const next = rel ? `${rel}/${e.name}` : e.name;
    const full = path.join(dir, e.name);
    if (e.isDirectory()) loadStdLibs(full, next, out);
    else if (e.isFile() && e.name.endsWith('.ashfox')) {
      const spec = virtualLibrarySpecifierFromPath(`library/std/${next}`);
      if (spec) out.set(spec, fs.readFileSync(full, 'utf8'));
    }
  }
  return out;
};
const STD_LIBS = loadStdLibs();
const relPosix = (_owner: string, spec: string): string => spec;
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
  const files: DirectoryFile[] = [
    {
      path: 'assets/structures/trim_room.ashfox',
      source: fs.readFileSync(path.join(dir, 'assets/structures/trim_room.ashfox'), 'utf8'),
    },
    {
      path: 'assets/models/test_plinth.ashfox',
      source: fs.readFileSync(path.join(dir, 'assets/models/test_plinth.ashfox'), 'utf8'),
    },
  ];
  const cfg = JSON.stringify({
    format: 'ashfox-workspace',
    version: 1,
    name: 'room-trim-check',
    packages: [
      {
        name: 'structures',
        root: 'assets/structures',
        manifest: {
          format: 'ashfox-package',
          version: 1,
          entries: [{ name: 'trim_room', path: 'trim_room.ashfox' }],
          modules: [],
          dependencies: [],
        },
      },
      {
        name: 'props',
        root: 'assets/models',
        manifest: {
          format: 'ashfox-package',
          version: 1,
          entries: [{ name: 'test_plinth', path: 'test_plinth.ashfox' }],
          modules: [],
          dependencies: [],
        },
      },
    ],
    include: ['assets/**/*.ashfox'],
    ignore: [],
    build: { directory: 'build' },
    exports: [],
  });
  const res = compileDirectoryWorkspace(cfg, files, STD_LIBS);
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
  density = 2;
  seed = 17;
  size = (15b, 16b, 15b);
  palette {
    wall = "minecraft:white_terracotta";
    frame = "minecraft:oak_log[axis=y]";
    floor = "minecraft:oak_planks";
    glass = "minecraft:glass_pane";
    stair = "minecraft:dark_oak_stairs";
    ridge = "minecraft:dark_oak_slab[type=bottom]";
    door = "minecraft:oak_door[facing=north,half=lower,hinge=left,open=false]";
  }
  floor f0 {
    y = 0b; height = 5b;
    room hall {
      from = (2b, 2b); size = (11b, 11b); kind = living;
      plinth = frame; floor = floor; wall = wall; frame = frame; ceiling = floor;
      interior { dna { arch = rustic; } }
    }
    facade hall.south { door { at = center; width = 1b; height = 2b; block = door; } }
  }
  floor f1 {
    y = 5b; height = 4b;
    room upper {
      from = (2b, 2b); size = (11b, 11b); kind = bedroom;
      floor = floor; wall = wall; frame = frame; ceiling = floor;
      interior { dna { arch = rustic; } }
    }
    facade upper.north { window { at = center; width = 2b; height = 2b; y_offset = 1b; glass = glass; } }
    facade upper.south { window { at = center; width = 2b; height = 2b; y_offset = 1b; glass = glass; } }
    facade upper.east { window { at = center; width = 2b; height = 2b; y_offset = 1b; glass = glass; } }
    facade upper.west { window { at = center; width = 2b; height = 2b; y_offset = 1b; glass = glass; } }
  }
  roof {
    on = upper;
    style = gable;
    axis = x;
    overhang = 1b;
    stair = stair;
    trim = frame;
    ridge = ridge;
    gable = wall;
  }
}`;
const assertFlowerBoxesFlush = (grid: StructureGrid, batches: BatchStore, label: string): void => {
  const fb = [...batches.batches.values()].find((b) => b.tileId === 'flower_box');
  assert.ok(fb && fb.positions.length > 0, `${label}: expected flower_box trim batch`);
  const pos = fb.positions.toArray();
  const [w, _h, d] = grid.size;
  const hw = w / 2;
  const hd = d / 2;
  const windows = grid.openings.filter((o) => o.kind === 'window');
  let minWallGap = Infinity;
  let maxOutward = -Infinity;
  for (let q = 0; q < pos.length / 12; q += 1) {
    const pBase = q * 12;
    let [minX, maxX, minY, maxY, minZ, maxZ] = [
      Infinity,
      -Infinity,
      Infinity,
      -Infinity,
      Infinity,
      -Infinity,
    ];
    for (let c = 0; c < 4; c += 1) {
      const gx = pos[pBase + c * 3]! + hw;
      const gy = pos[pBase + c * 3 + 1]!;
      const gz = pos[pBase + c * 3 + 2]! + hd;
      minX = Math.min(minX, gx);
      maxX = Math.max(maxX, gx);
      minY = Math.min(minY, gy);
      maxY = Math.max(maxY, gy);
      minZ = Math.min(minZ, gz);
      maxZ = Math.max(maxZ, gz);
    }
    const host = windows.find((op) => {
      if (minY < op.from[1] - 1.01 || maxY > op.from[1] + 0.01) return false;
      if (op.wall === 'north' || op.wall === 'south') {
        const wz = op.wall === 'north' ? op.from[2] : op.from[2] + 1;
        return maxX >= op.from[0] && minX <= op.to[0] + 1 && maxZ >= wz - 1.6 && minZ <= wz + 1.6;
      }
      const wx = op.wall === 'west' ? op.from[0] : op.from[0] + 1;
      return maxZ >= op.from[2] && minZ <= op.to[2] + 1 && maxX >= wx - 1.6 && minX <= wx + 1.6;
    });
    assert.ok(
      host,
      `${label}: flower_box quad [${minX},${minY},${minZ}]..[${maxX},${maxY},${maxZ}] missing host window`,
    );
    const qOutMin =
      host.wall === 'north'
        ? host.from[2] - maxZ
        : host.wall === 'south'
          ? minZ - (host.from[2] + 1)
          : host.wall === 'west'
            ? host.from[0] - maxX
            : minX - (host.from[0] + 1);
    const qOutMax =
      host.wall === 'north'
        ? host.from[2] - minZ
        : host.wall === 'south'
          ? maxZ - (host.from[2] + 1)
          : host.wall === 'west'
            ? host.from[0] - minX
            : maxX - (host.from[0] + 1);
    minWallGap = Math.min(minWallGap, qOutMin);
    maxOutward = Math.max(maxOutward, qOutMax);
    assert.ok(
      qOutMax <= 0.55,
      `${label}: flower_box on ${host.wall} floated ${qOutMax.toFixed(3)}m outside wall (> 0.55m)`,
    );
  }
  assert.ok(
    Math.abs(minWallGap) < 1e-6,
    `${label}: flower_box must touch wall plane flush (gap=${minWallGap})`,
  );
  assert.ok(maxOutward > 0.2 && maxOutward <= 0.55);
};
const assertBatchUvsOneToOne = (batch: BatchDraft): void => {
  const pos = batch.positions.toArray();
  const nrm = batch.normals.toArray();
  const uvs = batch.uvs.toArray();
  for (let i = 0; i < uvs.length; i += 1) {
    assert.ok(uvs[i]! >= 0 && uvs[i]! <= 1, `${batch.tileId} UV out of [0,1]: ${uvs[i]}`);
  }
  for (let q = 0; q < pos.length / 12; q += 1) {
    const pBase = q * 12;
    const uBase = q * 8;
    const nx = Math.abs(nrm[pBase]!);
    const ny = Math.abs(nrm[pBase + 1]!);
    let [minX, maxX, minY, maxY, minZ, maxZ] = [
      Infinity,
      -Infinity,
      Infinity,
      -Infinity,
      Infinity,
      -Infinity,
    ];
    for (let c = 0; c < 4; c += 1) {
      minX = Math.min(minX, pos[pBase + c * 3]!);
      maxX = Math.max(maxX, pos[pBase + c * 3]!);
      minY = Math.min(minY, pos[pBase + c * 3 + 1]!);
      maxY = Math.max(maxY, pos[pBase + c * 3 + 1]!);
      minZ = Math.min(minZ, pos[pBase + c * 3 + 2]!);
      maxZ = Math.max(maxZ, pos[pBase + c * 3 + 2]!);
    }
    const isAxisEdge = (i: number, j: number) => {
      const zeroAxes = [0, 1, 2].filter(
        (a) => Math.abs(pos[pBase + j * 3 + a]! - pos[pBase + i * 3 + a]!) < 1e-5,
      ).length;
      return zeroAxes >= 2;
    };
    const edgeLen = (i: number, j: number) =>
      Math.hypot(
        pos[pBase + j * 3]! - pos[pBase + i * 3]!,
        pos[pBase + j * 3 + 1]! - pos[pBase + i * 3 + 1]!,
        pos[pBase + j * 3 + 2]! - pos[pBase + i * 3 + 2]!,
      );
    const edgesAligned = isAxisEdge(0, 1) && isAxisEdge(1, 2);
    const duWorld = edgesAligned ? (nx > 0.5 ? maxZ - minZ : maxX - minX) : edgeLen(0, 1);
    const dvWorld = edgesAligned ? (ny > 0.5 ? maxZ - minZ : maxY - minY) : edgeLen(1, 2);
    const duUv = Math.abs(uvs[uBase + 2]! - uvs[uBase]!);
    const dvUv = Math.abs(uvs[uBase + 5]! - uvs[uBase + 1]!);
    assert.ok(duWorld <= 1.0001 && dvWorld <= 1.0001, `${batch.tileId} quad exceeded 1.0m`);
    assert.ok(
      Math.abs(duUv - duWorld) < 1e-5 && Math.abs(dvUv - dvWorld) < 1e-5,
      `${batch.tileId} UV (${duUv.toFixed(4)}x${dvUv.toFixed(4)}) stretched vs world (${duWorld.toFixed(4)}x${dvWorld.toFixed(4)})`,
    );
  }
};

const compileHouse = (source = TWO_STORY_RUSTIC_SRC) =>
  compileStructureUnits(
    testStructureCatalog,
    'house.ashfox',
    new Map<string, StructureSourceUnit>([
      ['house.ashfox', parseStructureSource(source, 'house.ashfox')],
    ]),
    {},
    relPosix,
  );

const customHeader = (headerDepth: number, arch = 'medieval') => {
  const base = resolveTrimProfile(testStructureCatalog.trim, arch);
  const opening = { ...base.slots.opening, headerDepth, headerTile: 'custom_header' };
  return { ...base, arch: 'custom', slots: { ...base.slots, opening } };
};

const testHeaderDepth = (): void => {
  const valid = { ...customHeader(3.75), arch: 'valid' };
  for (const depth of [NaN, Infinity, -Infinity, 0, -1, 8.001, 1e9]) {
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

  const { grid, lighting } = compileHouse(TWO_STORY_RUSTIC_SRC.replace('hall.south', 'hall.north'));
  const door = grid.openings.find((op) => op.kind === 'door' && op.wall === 'north')!;
  for (const depth of [3.75, 8]) {
    const profile = new TrimProfileRegistry(testSurfaceCatalog, [customHeader(depth)]).get(
      'custom',
    );
    const ctx = makeMeshCtx({ ...grid, interiors: [], openings: [door] }, lighting);
    emitArchitecturalTrims(ctx, makeScratch(), profile);
    const batch = ctx.batches.get('opaque', 'custom_header');
    const z = batch.positions.toArray().filter((_, i) => i % 3 === 2);
    assert.equal(Math.min(...z), door.from[2] - grid.size[2] / 2 - depth / 16);
    assertBatchUvsOneToOne(batch);
  }
};

const testSouthHeaderBoundary = (): void => {
  const { grid, lighting } = compileHouse();
  const door = grid.openings.find((op) => op.kind === 'door' && op.wall === 'south')!;
  const halfStep = 8 * Number.EPSILON;
  for (const depth of [Number.EPSILON, halfStep])
    assert.throws(
      () => new TrimProfileRegistry(testSurfaceCatalog, [customHeader(depth)]),
      /custom.*headerDepth/,
    );

  const profile = new TrimProfileRegistry(testSurfaceCatalog, [customHeader(halfStep * 2)]).get(
    'custom',
  );
  const ctx = makeMeshCtx({ ...grid, interiors: [], openings: [door] }, lighting);
  emitArchitecturalTrims(ctx, makeScratch(), profile);
  const positions = ctx.batches.get('opaque', 'custom_header').positions.toArray();
  const x = positions.filter((_, i) => i % 3 === 0);
  assert.ok(Math.max(...x) - Math.min(...x) > 1, 'south header must span multiple blocks');
};

const testSubdivisionBudget = (): void => {
  const { grid, lighting } = compileHouse();
  const ctx = makeMeshCtx(grid, lighting);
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
};

const testFlowerBoxFlushOnWallAndTrimRoom = (): void => {
  const room = compileTrimRoom();
  assertFlowerBoxesFlush(room.grid, emitTrimBatches(room.grid, room.lighting), 'trim_room');

  const house = compileHouse();
  assertFlowerBoxesFlush(house.grid, emitTrimBatches(house.grid, house.lighting), 'house');
};

const testMultiBlockTrimUvAndNoInternalCaps = (): void => {
  const house = compileHouse();
  const batches = emitTrimBatches(house.grid, house.lighting);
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

  const ctx = makeMeshCtx(house.grid, house.lighting);
  const emitted = emitStructureTrimBox(
    ctx,
    makeScratch(),
    [2, 5, 12],
    [2, 5, 13],
    { from: [0, 0, 16], to: [64, 4, 18.5], tileOverride: 'timber_trim' },
    'timber_trim',
    DIR_BIT.north,
  );
  // 4m run skipping north: 4 south + 4 up + 4 down + 1 east + 1 west = 14 quads (zero internal caps).
  assert.equal(emitted, 14);
  assertBatchUvsOneToOne(ctx.batches.get('opaque', 'timber_trim'));
};

const testSubdividedTrimAoContinuity = (): void => {
  const house = compileHouse();
  // Sample beside ground corner wall (x=2, y=1, z=12) where neighbors create non-uniform AO across all 6 faces.
  const ctx = makeMeshCtx(house.grid, house.lighting);
  emitStructureTrimBox(
    ctx,
    makeScratch(),
    [2, 1, 12],
    [2, 1, 13],
    { from: [0, 0, 0], to: [32, 32, 32], tileOverride: 'timber_trim' },
    'timber_trim',
    0,
  );
  const batch = ctx.batches.get('opaque', 'timber_trim');
  const pos = batch.positions.toArray();
  const nrm = batch.normals.toArray();
  const col = batch.colors.toArray();
  const seen = new Map<string, readonly [number, number, number]>();
  let sharedChecked = 0;
  let minR = Infinity;
  let maxR = -Infinity;
  for (let i = 0; i < pos.length / 3; i += 1) {
    const r = col[i * 3]!;
    const g = col[i * 3 + 1]!;
    const b = col[i * 3 + 2]!;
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
        `shared vertex ${key} AO seam: (${prev.join(',')}) vs (${r},${g},${b})`,
      );
    } else {
      seen.set(key, [r, g, b]);
    }
  }
  assert.ok(maxR - minR > 0.05, `expected non-uniform corner AO gradient, got ${minR}..${maxR}`);
  assert.ok(
    sharedChecked >= 12,
    `expected >= 12 shared vertices across subdivided faces, got ${sharedChecked}`,
  );
};

const main = async (): Promise<void> => {
  testHeaderDepth();
  testSouthHeaderBoundary();
  testSubdivisionBudget();
  testFlowerBoxFlushOnWallAndTrimRoom();
  testMultiBlockTrimUvAndNoInternalCaps();
  testSubdividedTrimAoContinuity();
  console.log('ashfox trim UV and flower box tests ok');
};

const pending = main().catch((err) => {
  console.error(err);
  process.exit(1);
});
const bucket = (globalThis as { __ashfoxEngineTestPromises?: Promise<unknown>[] })
  .__ashfoxEngineTestPromises;
if (Array.isArray(bucket)) bucket.push(pending);
