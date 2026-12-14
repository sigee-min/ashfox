import { testStructureCatalog } from '../support/look';
import { cell } from '../support/blocks';
import { testSurfaceCatalog } from '../support/look';
import assert from 'node:assert/strict';
import { buildStructureBakedMesh } from '../../src/compiler/structure/mesh/greedyMesh';
import { cacheBlockState } from '../../src/compiler/structure/mesh/faceTexture';
import { emitCulledGridShape } from '../../src/compiler/structure/mesh/shapes';
import type { StructureGrid } from '../../src/compiler/structure/contract';
import { describeBlockState } from '../../src/compiler/structure/tiles/blocks';
import type { IntVec3 } from '../../src/project/structure/contract';
import { CUBE_FACE_FRAMES, type CubeFaceDirection } from '../../src/model/scene';
import { publishReadonly } from '../../src/readonlyBuffer';
import { DEFAULT_ASHFOX_SETTINGS } from '../../src/settings';

const SLAB = 'minecraft:oak_slab[type=bottom]';
const TOP_SLAB = 'minecraft:oak_slab[type=top]';
const stair = (facing: string, half = 'bottom') =>
  `minecraft:stone_brick_stairs[facing=${facing},half=${half},shape=straight]`;

interface RunCase {
  readonly axis: 0 | 2;
  readonly target: string;
  readonly neighbor?: string;
  readonly offset?: IntVec3;
}

const cases: readonly RunCase[] = [
  { axis: 0, target: SLAB, neighbor: stair('east'), offset: [0, 0, -1] },
  { axis: 2, target: stair('west'), neighbor: stair('south'), offset: [-1, 0, 0] },
  { axis: 0, target: TOP_SLAB, neighbor: stair('east', 'top'), offset: [0, 1, 0] },
  { axis: 2, target: stair('east', 'top'), neighbor: stair('south', 'top'), offset: [0, 1, 0] },
  { axis: 0, target: SLAB, neighbor: stair('west'), offset: [0, -1, 0] },
  { axis: 2, target: stair('east'), neighbor: stair('north'), offset: [0, -1, 0] },
  { axis: 0, target: SLAB },
  { axis: 0, target: stair('north') },
  { axis: 2, target: stair('east') },
];

const fixture = ({ axis, target, neighbor, offset = [0, 0, 0] }: RunCase, len: number) => {
  const size: IntVec3 = axis === 0 ? [len, 3, 3] : [3, 3, len];
  const [w, h, d] = size;
  const cells: IntVec3[] = Array.from({ length: len }, (_, i) =>
    axis === 0 ? [i, 1, 1] : [1, 1, i],
  );
  const states = ['minecraft:air', target, ...(neighbor ? [neighbor] : [])];
  const voxels = new Int32Array(w * h * d);
  for (const [x, y, z] of cells) {
    voxels[(y * d + z) * w + x] = 1;
    if (neighbor) voxels[((y + offset[1]) * d + z + offset[2]) * w + x + offset[0]] = 2;
  }
  const grid: StructureGrid = {
    id: 'run_mask',
    trim: testStructureCatalog.trim,
    dataVersion: 3955,
    density: 1,
    seed: 1,
    size,
    states: states.map(cell),
    voxels: publishReadonly(voxels),
    customTags: new Array(voxels.length).fill(null),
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
  const ctx = {
    grid,
    descriptors: states.map(cell).map(describeBlockState),
    parsedStates: states.map(cell).map(cacheBlockState),
    lighting: { size, sky: new Uint8Array(voxels.length).fill(255) },
    maxY: h,
  };
  return { ctx, cells, axis };
};

interface Quad {
  readonly dir: CubeFaceDirection;
  readonly from: IntVec3;
  readonly to: IntVec3;
  readonly uvs: readonly number[];
  readonly stretched: boolean;
}

const collect = ({ ctx, cells, axis }: ReturnType<typeof fixture>, merged: boolean): Quad[] => {
  const quads: Quad[] = [];
  const scratch: Parameters<typeof emitCulledGridShape>[7] = {
    from: [0, 0, 0],
    to: [0, 0, 0],
    uvs: [],
    colors: [],
  };
  for (const [x, y, z] of merged ? cells.slice(0, 1) : cells) {
    const count = emitCulledGridShape(
      ctx,
      (_layer, _tile, dir, from, to, uvs, _colors, _flip, stretched) =>
        quads.push({ dir, from: [...from], to: [...to], uvs: [...uvs], stretched: !!stretched }),
      ctx.descriptors[1]!,
      ctx.parsedStates[1]!,
      x,
      y,
      z,
      scratch,
      merged ? { axis, len: cells.length } : undefined,
    );
    assert.ok(count > 0);
  }
  return quads;
};

const wrapped = (uv: number): number => Math.round((uv - Math.floor(uv)) * 1e9) / 1e9;

/** Sample every exposed quarter-cell patch, keeping its plane, normal and tile-space UV. */
const samples = (quads: readonly Quad[]): Map<string, readonly [number, number]> => {
  const result = new Map<string, readonly [number, number]>();
  for (const { dir, from, to, uvs } of quads) {
    const {
      axes: [n, u, v],
      normalSign,
      uSign,
      vSign,
    } = CUBE_FACE_FRAMES[dir];
    const width = to[u] - from[u];
    const height = to[v] - from[v];
    assert.equal(uvs[2]! - uvs[0]!, width, `${dir} physical U span`);
    assert.equal(uvs[1]! - uvs[7]!, height, `${dir} physical V span`);
    const plane = normalSign > 0 ? to[n] : from[n];
    for (let a = from[u] + 0.125; a < to[u]; a += 0.25) {
      for (let b = from[v] + 0.125; b < to[v]; b += 0.25) {
        const key = `${dir}:${plane}:${a}:${b}`;
        assert.ok(!result.has(key), `overlapping face at ${key}`);
        result.set(key, [
          wrapped(uvs[0]! + (uSign > 0 ? a - from[u] : to[u] - a)),
          wrapped(uvs[7]! + (vSign < 0 ? b - from[v] : to[v] - b)),
        ]);
      }
    }
  }
  return result;
};

for (const run of cases) {
  for (const len of [1, 2, 3]) {
    const f = fixture(run, len);
    const reference = collect(f, false);
    const merged = collect(f, true);
    assert.deepEqual(
      samples(merged),
      samples(reference),
      `axis ${run.axis}, length ${len}, ${run.target}`,
    );
    for (const q of merged) {
      const tangent = CUBE_FACE_FRAMES[q.dir].axes[0] !== run.axis;
      assert.equal(q.stretched, tangent && q.to[run.axis] - q.from[run.axis] > 1);
    }
    if (!run.neighbor && len > 1) {
      assert.ok(merged.length < reference.length, 'homogeneous runs reduce quad count');
      assert.ok(merged.some((q) => q.stretched && q.to[run.axis] - q.from[run.axis] === len));
    }
  }
}

// Issue #1034: inspect the actual LOD0 mesh, not just the pre-atlas run emission.
// A long enough course retains repeating batches instead of demoting all merged quads.
const testBakedRun = (run: RunCase, dir: CubeFaceDirection, plane: number, len: number) => {
  const f = fixture(run, len);
  const mesh = buildStructureBakedMesh(testSurfaceCatalog, f.ctx.grid, f.ctx.lighting, {});
  const {
    axes: [n, u, v],
    normalSign,
  } = CUBE_FACE_FRAMES[dir];
  const expected = collect(f, false)
    .filter((q) => q.dir === dir && (normalSign < 0 ? q.from[n] : q.to[n]) === plane)
    .map((q) => [q.from[u], q.to[u], q.from[v], q.to[v]]);
  const actual: number[][] = [];
  let retainedMerge = false;
  for (const { positions, normals, uvs, textureId } of mesh.batches) {
    const texture = mesh.textures[textureId]!;
    const tilePx = DEFAULT_ASHFOX_SETTINGS.blocks.tilePx;
    for (let i = 0; i < positions.length; i += 12) {
      const coord = (axis: 0 | 1 | 2) => [0, 3, 6, 9].map((j) => positions[i + j + axis]!);
      const ns = coord(n);
      const us = coord(u);
      const vs = coord(v);
      // Architectural end trims can project outside the run; compare the cell interface itself.
      const withinRun = Math.min(...us) >= -len / 2 && Math.max(...us) <= len / 2;
      if (withinRun && normals[i + n] === normalSign && ns.every((value) => value === plane)) {
        assert.ok(texture.packedAtlas, 'partial fragments use non-repeating atlas sampling');
        const uv = (i / 12) * 8;
        const du = ((uvs[uv + 2]! - uvs[uv]!) * texture.width) / tilePx;
        const dv = ((uvs[uv + 1]! - uvs[uv + 7]!) * texture.height) / tilePx;
        assert.ok(Math.abs(du - (Math.max(...us) - Math.min(...us))) < 1e-9);
        assert.ok(Math.abs(dv - (Math.max(...vs) - Math.min(...vs))) < 1e-9);
        actual.push([Math.min(...us), Math.max(...us), Math.min(...vs), Math.max(...vs)]);
      }
      if (normals[i + n] === -normalSign && ns.every((value) => value === plane - normalSign)) {
        retainedMerge ||= Math.max(...us) - Math.min(...us) === len;
      }
    }
  }
  assert.ok(expected.length >= len, 'partial neighbor exposes disjoint fragments');
  assert.deepEqual(actual.sort(), expected.sort(), `${dir} baked run matches per-cell visibility`);
  if (len >= 16) assert.ok(retainedMerge, 'unoccluded opposing face still spans the whole run');
  return actual;
};

for (const len of [2, 16]) {
  const north = testBakedRun(cases[0]!, 'north', -0.5, len);
  assert.deepEqual(
    north.sort((a, b) => a[0]! - b[0]!),
    Array.from({ length: len }, (_, i) => [i - len / 2, i + 0.25 - len / 2, 1.25, 1.5]),
  );
}
testBakedRun(cases[1]!, 'west', -0.5, 16);
