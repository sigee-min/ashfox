import { registerTest } from '../support/pending';
import { testStructureCatalog } from '../support/look';
import { cell } from '../support/blocks';
import assert from 'node:assert/strict';
import { publishReadonly } from '../../src/readonlyBuffer';
import { indexTrimCandidates } from '../../src/compiler/structure/trim/trimCandidates';
import { createHash } from 'node:crypto';
import type { MeshCtx } from '../../src/compiler/structure/mesh/batch';
import { cacheBlockState } from '../../src/compiler/structure/mesh/faceTexture';
import { describeBlockState } from '../../src/compiler/structure/tiles/blocks';
import {
  emitChimneyCaps,
  emitRoofEavesAndBargeboards,
  type TrimCtx,
} from '../../src/compiler/structure/trim/trimEaves';
import { emitGableWindows } from '../../src/compiler/structure/trim/trimGable';
import type { StructureGrid, StructureOpeningMeta } from '../../src/compiler/structure/contract';
import { emitWindowAndDoorTrims } from '../../src/compiler/structure/trim/trimOpenings';
import {
  resolveTrimProfile,
  type TrimProfile,
} from '../../src/compiler/structure/trim/trimProfile';
import { testSurfaceCatalog } from '../support/look';
import { buildStructureBakedMesh } from '../../src/index';
import { compileOne, makeBuildingSource, validateGlb } from '../support/trimfixture';

const roofSample = (grid: MeshCtx['grid']) => {
  const hash = createHash('sha256');
  const record = (...args: unknown[]) => {
    hash.update(JSON.stringify(args));
    return 1;
  };
  const t: TrimCtx = {
    ctx: {
      grid,
      descriptors: grid.states.map(describeBlockState),
      parsedStates: grid.states.map(cacheBlockState),
      maxY: grid.size[1],
    },
    profile: resolveTrimProfile(testStructureCatalog.trim, 'rustic'),
    emitBox: record,
    emitStrut: record,
  };
  const { slopes, stairs, bricks } = indexTrimCandidates(t.ctx);
  let probes = 0;
  const voxels = new Proxy(grid.voxels, {
    get(target, key) {
      probes++;
      return Reflect.get(target, key);
    },
  });
  const observed = { ...t, ctx: { ...t.ctx, grid: { ...grid, voxels } } };
  const gables = emitGableWindows(observed, slopes);
  const faceReads = probes;
  probes = 0;
  const counts = [
    gables,
    emitRoofEavesAndBargeboards(observed, stairs),
    emitChimneyCaps(observed, bricks),
  ];
  const candidates = [
    [...slopes.values()].reduce((n, s) => n + s.size, 0),
    [...stairs.values()].reduce((n, s) => n + s.cells.length, 0),
    bricks.length,
  ];
  return { candidates, counts, probes, faceReads, digest: hash.digest('hex') };
};

const sparseRoof = (base: MeshCtx['grid'], n: number) => {
  const states = [
    'minecraft:air',
    'minecraft:bricks',
    'minecraft:oak_stairs[facing=east,half=bottom]',
    'minecraft:oak_stairs[facing=north,half=top]',
    'minecraft:stone',
  ];
  const cells = new Int32Array(n * n * 8);
  const set = (x: number, y: number, z: number, id: number) => {
    cells[(y * n + z) * n + x] = id;
  };
  for (let y = 1; y <= 4; y++) set(0, y, 0, 1);
  set(4, 2, 1, 2);
  set(4, 2, 2, 2);
  set(4, 2, 4, 2);
  set(3, 1, 4, 4);
  set(5, 2, 2, 3);
  return roofSample({
    ...base,
    size: [n, 8, n],
    rooms: [],
    states: states.map(cell),
    voxels: publishReadonly(cells),
    customTags: Array<null>(cells.length).fill(null),
  });
};

// SHA-256 of the ordered box and strut arguments from the original volume scans.
function assertRoofParity(grid: MeshCtx['grid'], axis: 'x' | 'z') {
  const { counts, candidates, digest } = roofSample(grid);
  const alongX = axis === 'x';
  assert.deepEqual(counts, alongX ? [144, 14, 0] : [168, 12, 0]);
  assert.deepEqual(candidates, alongX ? [52, 110, 0] : [52, 108, 0]);
  assert.equal(
    digest,
    alongX
      ? 'a8a8417da0b495a363820c0c767cc6fe4ae3254e9ba2b5c957aaf869ffec5f4b'
      : '14c696f3b53680ef5755738fe13534cb35cacade7be335e594aea00d9302f18a',
  );
}

function assertSparseRoof(grid: MeshCtx['grid']) {
  const small = sparseRoof(grid, 8);
  assert.deepEqual(small.candidates, [16, 3, 2]);
  assert.deepEqual(small.counts, [0, 6, 3]);
  assert.equal(small.digest, '92564b0aa5cbb292e8b879f4ea81c0324665c0d9c0fe73d1f81a2f7477883f7b');
  const { faceReads, ...large } = sparseRoof(grid, 64);
  const { faceReads: smallReads, ...reference } = small;
  assert.ok(faceReads <= smallReads);
  assert.deepEqual(large, reference);
  const voxels = publishReadonly(new Int32Array(32 ** 3).fill(1));
  for (const states of [
    ['minecraft:air', 'minecraft:stone'],
    ['minecraft:air', 'minecraft:stone', 'minecraft:bricks', 'minecraft:oak_stairs'],
  ]) {
    const flat = roofSample({
      ...grid,
      size: [32, 32, 32],
      rooms: [],
      states: states.map(cell),
      voxels,
      customTags: Array<null>(voxels.length).fill(null),
    });
    assert.deepEqual(flat.candidates, [0, 0, 0]);
    assert.deepEqual(flat.counts, [0, 0, 0]);
    assert.equal(flat.probes, 0);
    assert.equal(flat.faceReads, 0);
  }
}

const collect = (
  grid: StructureGrid,
  op: StructureOpeningMeta,
  profile: TrimProfile,
  maxY = grid.size[1],
) => {
  const boxes: { tile: string; start: number; end: number; height: number }[] = [];
  const axis = op.wall === 'north' ? 0 : 2;
  const count = emitWindowAndDoorTrims({
    ctx: {
      grid: { ...grid, openings: [op], interiors: [] },
      descriptors: grid.states.map(describeBlockState),
      parsedStates: grid.states.map(cacheBlockState),
      maxY,
    },
    profile,
    emitStrut: () => assert.fail('unexpected strut'),
    emitBox(pos, _sample, spec, tile) {
      const base = pos[axis] * 16;
      boxes.push({
        tile,
        start: base + spec.from[axis],
        end: base + spec.to[axis],
        height: spec.to[1] - spec.from[1],
      });
      return 1;
    },
  });
  assert.equal(count, boxes.length);
  return boxes;
};

const assertRouting = (
  grid: StructureGrid,
  op: StructureOpeningMeta,
  profile: TrimProfile,
  shutters: boolean,
) => {
  const { jambTile, archTile, headerStyle } = profile.slots.opening;
  const door = collect(grid, { ...op, kind: 'door' }, profile);
  const arch = collect(grid, { ...op, kind: 'arch' }, profile);
  const arcade = collect(grid, { ...op, kind: 'arcade' }, profile);
  const bay = collect(grid, { ...op, kind: 'bay_window' }, profile);
  const window = collect(grid, op, profile);
  assert.equal(door.length, headerStyle === 'keystone_arch' ? 6 : 5);
  assert.equal(arch.length, door.length + 8);
  assert.deepEqual(arcade, arch);
  const jambs = door.slice(0, 2);
  assert.deepEqual(
    jambs.map((box) => box.tile),
    [jambTile, jambTile],
  );
  assert.deepEqual(
    arch.slice(0, 2),
    jambs.map((box) => ({ ...box, tile: archTile })),
  );
  assert.deepEqual(arch.slice(10), door.slice(2));
  assert.deepEqual(bay.slice(0, arch.length), [...jambs, ...arch.slice(2)]);
  assert.ok(bay.length > arch.length);
  assert.deepEqual(window.slice(0, bay.length), bay);
  assert.deepEqual(
    window.slice(bay.length).map((box) => box.height),
    shutters ? [31, 1.5, 1.5, 31, 1.5, 1.5] : [],
  );
};

const assertOpeningTrim = (grid: StructureGrid, width: number): void => {
  const profile = resolveTrimProfile(testStructureCatalog.trim, 'gothic');
  for (const wall of ['north', 'east'] as const) {
    const op = grid.openings.find((o) => o.wall === wall && o.kind === 'window');
    assert.ok(op);
    const axis = wall === 'north' ? 0 : 2;
    assert.equal(op.to[axis] - op.from[axis] + 1, width);
    const midpoint = (op.from[axis] + op.to[axis] + 1) * 8;
    const keys = collect(grid, op, profile).filter((box) => box.height === 6.8);
    assert.deepEqual(keys, [
      {
        tile: profile.slots.opening.keystoneTile,
        start: midpoint - 2,
        end: midpoint + 2,
        height: 6.8,
      },
    ]);
    const clipped = collect(grid, op, profile, op.to[1] + 1);
    assert.ok(!clipped.some((box) => box.height === 6.8));
    if (width === 2) {
      assertRouting(grid, op, resolveTrimProfile(testStructureCatalog.trim, 'medieval'), true);
      assertRouting(grid, op, profile, false);
    }
  }
};

const roofSource = makeBuildingSource(
  'azimuth_lodge',
  'rustic',
  'gable',
  'white_terracotta',
  'oak_log(axis = y)',
);
for (const axis of ['x', 'z'] as const) {
  const { grid } = compileOne(roofSource.replace('axis = x;', 'axis = ' + axis + ';'));
  assertRoofParity(grid, axis);
  if (axis === 'x') assertSparseRoof(grid);
}

const courtyard = makeBuildingSource(
  'saffron_court',
  'gothic',
  'gable',
  'stone_bricks',
  'chiseled_stone_bricks',
).replace('hall.west', 'hall.north');
for (const width of [2, 3]) {
  const source = courtyard.replaceAll('width = 2b', `width = ${width}b`);
  assertOpeningTrim(compileOne(source, 'saffron_court.ashfox').grid, width);
}

const maxMeshY = (mesh: ReturnType<typeof buildStructureBakedMesh>): number => {
  let peak = -Infinity;
  for (const batch of mesh.batches) {
    for (let i = 1; i < batch.positions.length; i += 3) {
      if (batch.positions[i]! > peak) peak = batch.positions[i]!;
    }
  }
  return peak;
};

const hasBatchVertexInside = (
  mesh: ReturnType<typeof buildStructureBakedMesh>,
  x0: number,
  x1: number,
  y0: number,
  y1: number,
  z0: number,
  z1: number,
): boolean => {
  for (const b of mesh.batches) {
    for (let i = 0; i < b.positions.length; i += 3) {
      const [x, y, z] = [b.positions[i]!, b.positions[i + 1]!, b.positions[i + 2]!];
      if (x > x0 && x < x1 && y > y0 && y < y1 && z > z0 && z < z1) return true;
    }
  }
  return false;
};

const hasDownwardQuadAtY = (
  mesh: ReturnType<typeof buildStructureBakedMesh>,
  yTarget: number,
): boolean => {
  for (const b of mesh.batches) {
    for (let i = 0; i < b.positions.length; i += 3) {
      if (Math.abs(b.positions[i + 1]! - yTarget) < 1e-4 && b.normals[i + 1]! < -0.9) return true;
    }
  }
  return false;
};

const testCanopyClearanceAndCutawaySafety = (): void => {
  const clearDoor = compileOne(
    makeBuildingSource(
      'clear_canopy',
      'modern',
      'flat_parapet',
      'smooth_quartz',
      'gray_concrete',
      false,
    ),
    'clear_canopy.ashfox',
  );
  const blockedDoor = compileOne(
    makeBuildingSource(
      'blocked_canopy',
      'modern',
      'flat_parapet',
      'smooth_quartz',
      'gray_concrete',
      true,
    ),
    'blocked_canopy.ashfox',
  );
  assert.ok(
    (clearDoor.bakedMesh.trimCount ?? 0) > (blockedDoor.bakedMesh.trimCount ?? 0),
    'clear door emits canopy and sconces that blocked door skips safely',
  );
  const [w, _h, d] = blockedDoor.grid.size;
  assert.equal(
    hasBatchVertexInside(
      blockedDoor.bakedMesh,
      6 - w / 2 + 0.05,
      9 - w / 2 - 0.05,
      1.05,
      4.95,
      11 - d / 2 + 0.05,
      13 - d / 2 - 0.05,
    ),
    false,
    'blocked door canopy/trims must never clip inside blocking solid obstacle',
  );
  assert.ok(
    hasDownwardQuadAtY(clearDoor.bakedMesh, 3 + 4.6 / 16),
    'modern flat_cantilever canopy brackets must preserve exposed underside face',
  );
  // Cutaway at y=4 must never emit trim geometry above y=4.0
  const cutaway = buildStructureBakedMesh(
    testSurfaceCatalog,
    clearDoor.grid,
    clearDoor.lighting,
    clearDoor.customModels,
    { cutawayY: 4 },
  );
  assert.ok(maxMeshY(cutaway) <= 4.0001, `cutaway trim exceeded maxY=4: ${maxMeshY(cutaway)}`);
  const rebuilt = buildStructureBakedMesh(
    testSurfaceCatalog,
    clearDoor.grid,
    clearDoor.lighting,
    clearDoor.customModels,
  );
  assert.equal(rebuilt.trimCount, clearDoor.bakedMesh.trimCount);
};

const hasNonAxisAlignedGableTimber = (
  mesh: ReturnType<typeof buildStructureBakedMesh>,
  minY: number,
): boolean => {
  for (const b of mesh.batches) {
    if (b.layer !== 'opaque') continue;
    for (let i = 0; i < b.indices.length; i += 3) {
      const ia = b.indices[i]! * 3;
      const ya = b.positions[ia + 1]!;
      if (ya < minY) continue;
      const nx = Math.abs(b.normals[ia]!);
      const ny = Math.abs(b.normals[ia + 1]!);
      const nz = Math.abs(b.normals[ia + 2]!);
      const aligned = nx > 0.99 || ny > 0.99 || nz > 0.99;
      if (!aligned) return true;
    }
  }
  return false;
};

const jettySrc = `ashfox 1
structure frame_graph_test {
  density = 2; seed = 42; size = (15b, 16b, 15b);
  palette {
    plaster = white_terracotta;
    planks = oak_planks;
    stone = stone_bricks;
    glass = glass_pane;
    roof = spruce_stairs;
    ridge = spruce_slab(type = bottom);
    door = oak_door(facing = north, half = lower, hinge = left, open = false);
  }
  floor ground {
    y = 0b; height = 4b;
    room r0 { from = (2b, 2b); size = (11b, 9b); kind = living; plinth = stone; floor = planks; wall = stone; ceiling = planks; }
    facade r0.south { door { at = 3b; width = 1b; height = 2b; block = door; } }
  }
  floor upper {
    y = 4b; height = 4b; jetty_s = 1b; jetty_n = 1b;
    room r1 { from = (2b, 2b); size = (11b, 9b); kind = living; floor = planks; wall = plaster; ceiling = planks; }
    facade r1.south { window { at = 2b; width = 1b; height = 2b; y_offset = 1b; glass = glass; } }
  }
  roof { on = r1; style = gable; axis = z; overhang = 1b; pitch = steep; stair = roof; ridge = ridge; gable = plaster; }
  box { from = (7b, 9b, 1b); to = (7b, 10b, 1b); block = glass; }
}`;

const testConnectedFrameGraphAndOrientedGableStruts = async (): Promise<void> => {
  const fg = compileOne(jettySrc, 'fg.ashfox');
  const [fw, , fd] = fg.grid.size;
  // Continuous jetty belt wraps exposed convex corner at (x=2, y=4, z=11) past the wall edge.
  assert.ok(
    hasBatchVertexInside(
      fg.bakedMesh,
      2 - fw / 2 - 0.25,
      2 - fw / 2 - 0.005,
      4.01,
      4.35,
      11 - fd / 2 + 0.99,
      11 - fd / 2 + 1.25,
    ),
    'jetty belt course must wrap around exposed convex corner without 1b gap',
  );
  // King studs frame the window [4, 6] and symmetric intermediate bay stud sits centered at x=9 [9.38..9.62].
  for (const sx of [4, 6, 9]) {
    assert.ok(
      hasBatchVertexInside(
        fg.bakedMesh,
        sx - fw / 2 + 0.35,
        sx - fw / 2 + 0.65,
        5.2,
        6.8,
        11 - fd / 2 + 1.005,
        11 - fd / 2 + 1.25,
      ),
      `expected continuous vertical stud at x=${sx}`,
    );
  }
  // True non-axis-aligned oriented 3D timber struts must exist in gable (y >= 8).
  assert.ok(
    hasNonAxisAlignedGableTimber(fg.bakedMesh, 8.0),
    'gable truss must emit true oriented non-axis-aligned 3D timber struts',
  );
  // Struts must stay clear of north gable window interior (x=7, y=9..10, z=1).
  assert.equal(
    hasBatchVertexInside(
      fg.bakedMesh,
      7 - fw / 2 + 0.25,
      8 - fw / 2 - 0.25,
      9.2,
      10.7,
      1 - fd / 2 - 0.25,
      1 - fd / 2 - 0.005,
    ),
    false,
    'gable opening interior must remain clear of intersecting strut vertices',
  );
  await validateGlb(fg, 'frame_graph_test');
};

const main = async (): Promise<void> => {
  testCanopyClearanceAndCutawaySafety();
  await testConnectedFrameGraphAndOrientedGableStruts();
  console.log('ashfox trim mesh tests ok');
};

registerTest(main());
