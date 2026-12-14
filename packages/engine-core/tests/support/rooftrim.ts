import { testStructureCatalog } from '../support/look';
import { cell } from './blocks';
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
import { resolveTrimProfile } from '../../src/compiler/structure/trim/trimProfile';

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
export function assertRoofParity(grid: MeshCtx['grid'], axis: 'x' | 'z') {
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

export function assertSparseRoof(grid: MeshCtx['grid']) {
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
