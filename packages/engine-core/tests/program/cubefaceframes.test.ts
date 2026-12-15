import { testStructureCatalog } from '../support/look';
import { cell } from '../support/blocks';
import assert from 'node:assert/strict';
import {
  CUBE_FACE_DIRECTIONS,
  CUBE_FACE_FRAMES,
  type CubeFaceDirection,
  IDENTITY_TRANSFORM,
} from '../../src/model/scene';
import type { CubeNode, Vec3 } from '../../src/model';
import { createProjectDocument } from '../../src/project/create';
import { compileOpaqueCubeFaceOcclusion } from '../../src/export/occlusion/cube';
import {
  DIRS6,
  DIRS4,
  DIR_OFFSETS6,
  CARDINALS,
  OPPOSITE,
} from '../../src/compiler/structure/gridQuery';
import { FACE_BASIS, FACE_CORNER_TABLE } from '../../src/compiler/structure/mesh/lighting';
import {
  createBatchDraft,
  finalizeBatchDraft,
  pushQuad,
  sliceDimsFor,
} from '../../src/compiler/structure/mesh/batch';
import { faceAxes } from '../../src/compiler/structure/mesh/lodContext';
import { cacheBlockState, writeSpecBoxUv } from '../../src/compiler/structure/mesh/faceTexture';
import {
  isBoxBoundaryOccluded,
  sliceRowStart,
  writeSliceBounds,
} from '../../src/compiler/structure/mesh/greedyMask';
import {
  MASK_D,
  MASK_U,
  MASK_UD,
  type LocalBoxSpec,
} from '../../src/compiler/structure/mesh/subvoxelBox';
import { emitCulledGridShape, shapeBoxSpecs } from '../../src/compiler/structure/mesh/shapes';
import {
  OUTWARD,
  PERP_DIRS,
  writeOutwardBoxSpec,
} from '../../src/compiler/structure/mesh/subvoxelTrim';
import { DIR_BIT } from '../../src/compiler/structure/trim/trimEaves';
import { describeBlockState } from '../../src/compiler/structure/tiles/blocks';
import type { StructureGrid } from '../../src/compiler/structure/contract';
import { publishReadonly } from '../../src/readonlyBuffer';
import {
  buildInteriorOcclusionCtx,
  indexOpaqueBoxFaces,
  isSubQuadOccluded,
} from '../../src/compiler/structure/interior/meshOcclusion';
import type { SubVoxelBoxIR } from '../../src/compiler/structure/interior/contract';

// Independent pre-refactor contract: order, signed basis, exact AO/UV corner order and bit positions.
const EXPECTED = [
  {
    dir: 'north',
    axes: [2, 0, 1],
    normal: [0, 0, -1],
    u: [-1, 0, 0],
    v: [0, 1, 0],
    corners: [1, 0, 0, 0, 0, 0, 0, 1, 0, 1, 1, 0],
    bit: 1,
    opposite: 'south',
  },
  {
    dir: 'south',
    axes: [2, 0, 1],
    normal: [0, 0, 1],
    u: [1, 0, 0],
    v: [0, 1, 0],
    corners: [0, 0, 1, 1, 0, 1, 1, 1, 1, 0, 1, 1],
    bit: 2,
    opposite: 'north',
  },
  {
    dir: 'east',
    axes: [0, 2, 1],
    normal: [1, 0, 0],
    u: [0, 0, -1],
    v: [0, 1, 0],
    corners: [1, 0, 1, 1, 0, 0, 1, 1, 0, 1, 1, 1],
    bit: 4,
    opposite: 'west',
  },
  {
    dir: 'west',
    axes: [0, 2, 1],
    normal: [-1, 0, 0],
    u: [0, 0, 1],
    v: [0, 1, 0],
    corners: [0, 0, 0, 0, 0, 1, 0, 1, 1, 0, 1, 0],
    bit: 8,
    opposite: 'east',
  },
  {
    dir: 'up',
    axes: [1, 0, 2],
    normal: [0, 1, 0],
    u: [1, 0, 0],
    v: [0, 0, -1],
    corners: [0, 1, 1, 1, 1, 1, 1, 1, 0, 0, 1, 0],
    bit: 16,
    opposite: 'down',
  },
  {
    dir: 'down',
    axes: [1, 0, 2],
    normal: [0, -1, 0],
    u: [1, 0, 0],
    v: [0, 0, 1],
    corners: [0, 0, 0, 1, 0, 0, 1, 0, 1, 0, 0, 1],
    bit: 32,
    opposite: 'up',
  },
] as const;
type ExpectedFrame = (typeof EXPECTED)[number];

const testCanonicalFrame = (): void => {
  assert.deepEqual(
    CUBE_FACE_DIRECTIONS,
    EXPECTED.map((e) => e.dir),
  );
  assert.equal(DIRS6, CUBE_FACE_DIRECTIONS);
  assert.equal(FACE_BASIS, CUBE_FACE_FRAMES);
  assert.ok(Object.isFrozen(CUBE_FACE_DIRECTIONS) && Object.isFrozen(CUBE_FACE_FRAMES));
  for (const [index, e] of EXPECTED.entries()) {
    const frame = CUBE_FACE_FRAMES[e.dir];
    const [n, u, v] = e.axes;
    assert.deepEqual(frame.axes, e.axes);
    assert.deepEqual([frame.normal, frame.uAxis, frame.vAxis], [e.normal, e.u, e.v]);
    assert.deepEqual([frame.normalSign, frame.uSign, frame.vSign], [e.normal[n], e.u[u], e.v[v]]);
    assert.deepEqual(frame.corners, e.corners);
    assert.deepEqual(
      [frame.direction, frame.index, frame.bit, frame.opposite],
      [e.dir, index, e.bit, e.opposite],
    );
    assert.equal(DIR_BIT[e.dir], e.bit);
    assert.equal(FACE_CORNER_TABLE[e.dir], frame.corners);
    assert.ok(
      [frame, frame.axes, frame.normal, frame.uAxis, frame.vAxis, frame.corners].every(
        Object.isFrozen,
      ),
    );
    assert.deepEqual(faceAxes(e.dir), e.axes);
    const size = [3, 5, 7] as const;
    assert.deepEqual(sliceDimsFor(e.dir, ...size), {
      axis: n,
      sliceLen: size[n],
      uLen: size[u],
      vLen: size[v],
    });
    const offsets = [1.5, 0, 3.5] as const;
    const from: [number, number, number] = [0, 0, 0];
    const to: [number, number, number] = [0, 0, 0];
    writeSliceBounds(n, 2, 3, 4, 5, 6, offsets[0], offsets[2], from, to);
    assert.deepEqual([from[n], from[u], from[v]], [2 - offsets[n], 3 - offsets[u], 4 - offsets[v]]);
    assert.deepEqual([to[n], to[u], to[v]], [3 - offsets[n], 8 - offsets[u], 10 - offsets[v]]);
    const stride = [1, 21, 3] as const;
    assert.equal(sliceRowStart(n, 2, 4, 3, 7), 2 * stride[n] + 4 * stride[v]);
  }
  assert.deepEqual(DIR_OFFSETS6, [
    [1, 0, 0],
    [-1, 0, 0],
    [0, 1, 0],
    [0, -1, 0],
    [0, 0, 1],
    [0, 0, -1],
  ]);
  assert.deepEqual(DIRS4, [
    [1, 0],
    [-1, 0],
    [0, 1],
    [0, -1],
  ]);
  assert.deepEqual([MASK_D, MASK_U, MASK_UD], [32, 16, 48]);
};

// #R7-15: sub-block UVs follow the face basis, so adjacent sub-quads sample continuous tile regions.
const expectedUv = (dir: CubeFaceDirection, p: readonly number[]): readonly [number, number] => {
  const [x, y, z] = [p[0]! / 16, p[1]! / 16, p[2]! / 16];
  if (dir === 'north') return [1 - x, 1 - y];
  if (dir === 'south') return [x, 1 - y];
  if (dir === 'east') return [1 - z, 1 - y];
  if (dir === 'west') return [z, 1 - y];
  if (dir === 'up') return [x, z];
  return [x, 1 - z];
};

const testSubBlockUvContinuity = (): void => {
  const dirs = CUBE_FACE_DIRECTIONS;
  const specs: readonly LocalBoxSpec[] = [
    { from: [0, 0, 0], to: [4, 8, 12] },
    { from: [4, 8, 12], to: [16, 16, 16] },
    { from: [3, 5, 7], to: [11, 9, 13] },
  ];
  const uvs: number[] = [];
  for (const spec of specs) {
    for (const dir of dirs) {
      writeSpecBoxUv(dir, spec, uvs);
      const t = FACE_CORNER_TABLE[dir];
      for (let c = 0; c < 4; c += 1) {
        const p = [0, 1, 2].map((a) => (t[c * 3 + a] ? spec.to[a]! : spec.from[a]!));
        const [eu, ev] = expectedUv(dir, p);
        assert.ok(Math.abs(uvs[c * 2]! - eu) < 1e-9, `${dir} corner ${c} u`);
        assert.ok(Math.abs(uvs[c * 2 + 1]! - ev) < 1e-9, `${dir} corner ${c} v`);
      }
    }
  }
};

const testQuadParity = (): void => {
  const from: Vec3 = [-2, 3, 7];
  const to: Vec3 = [1, 8, 14];
  const uv = [0.1, 0.9, 0.7, 0.9, 0.7, 0.2, 0.1, 0.2];
  const colors = Array.from({ length: 12 }, (_, i) => i / 12);
  for (const e of EXPECTED) {
    for (const flip of [false, true]) {
      const draft = createBatchDraft('opaque', 'stone', 'stone');
      pushQuad(draft, e.dir, from, to, uv, colors, flip);
      const batch = finalizeBatchDraft(draft);
      assert.deepEqual(
        batch.positions,
        e.corners.map((s, i) => (s ? to : from)[i % 3]),
      );
      assert.deepEqual(batch.normals, Array.from({ length: 4 }, () => e.normal).flat());
      assert.deepEqual(batch.uvs, uv);
      assert.deepEqual(batch.colors, colors);
      assert.deepEqual(batch.indices, flip ? [1, 2, 3, 1, 3, 0] : [0, 1, 2, 0, 2, 3]);
    }
  }
};

const STATES = ['minecraft:air', 'minecraft:stone'];
const CENTER = [2, 2, 2] as const;
const gridOf = (neighbor?: Vec3, custom = false): StructureGrid => {
  const voxels = new Int32Array(125);
  const customTags: (string | null)[] = new Array(125).fill(null);
  if (neighbor) {
    const [x, y, z] = neighbor;
    const i = (y * 5 + z) * 5 + x;
    voxels[i] = 1;
    if (custom) customTags[i] = 'custom';
  }
  return {
    id: 'faces',
    trim: testStructureCatalog.trim,
    dataVersion: 1,
    density: 1,
    seed: 0,
    size: [5, 5, 5],
    states: STATES.map(cell),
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
};

const descriptors = STATES.map(cell).map(describeBlockState);
const states = STATES.map(cell).map(cacheBlockState);
const FULL: LocalBoxSpec = { from: [0, 0, 0], to: [16, 16, 16] };
const INSET: LocalBoxSpec = { from: [1, 2, 3], to: [13, 14, 15] };
const cull = (
  grid: StructureGrid,
  spec: LocalBoxSpec,
  index: number,
  maxY = 5,
  pos: Vec3 = CENTER,
): boolean => isBoxBoundaryOccluded(grid, descriptors, maxY, 'slab', null, spec, ...pos, index);

const testBoundaryCullAndSkip = (): void => {
  for (const [index, e] of EXPECTED.entries()) {
    const near: Vec3 = [2 + e.normal[0], 2 + e.normal[1], 2 + e.normal[2]];
    const occupied = gridOf(near);
    const empty = gridOf();
    for (const [j, face] of EXPECTED.entries()) {
      assert.equal(cull(occupied, FULL, j), j === index, `${e.dir} neighbor -> ${face.dir}`);
      assert.equal(
        cull(empty, { ...INSET, skipMask: e.bit }, j),
        j === index,
        `${e.dir} skip -> ${face.dir}`,
      );
      assert.equal(cull(occupied, INSET, j), false, 'inset face cannot be culled by neighbor');
    }
    assert.equal(
      cull(gridOf(near, true), FULL, index),
      false,
      'custom placement is not opaque voxel',
    );
    const edge: [number, number, number] = [...CENTER];
    edge[e.axes[0]] = e.normal[e.axes[0]] > 0 ? 4 : 0;
    assert.equal(cull(empty, FULL, index, 5, edge), false, 'grid edge is exposed');
  }
  assert.equal(cull(gridOf([2, 3, 2]), FULL, 4, 3), false, 'LOD height cap exposes top face');
};

const testGridShapeOrder = (): void => {
  const state = 'minecraft:stone_brick_slab[type=bottom]';
  const grid = gridOf();
  const dirs: CubeFaceDirection[] = [];
  const count = emitCulledGridShape(
    {
      grid,
      descriptors,
      parsedStates: states,
      lighting: { size: grid.size, sky: new Uint8Array(125).fill(255) },
      maxY: 5,
    },
    (_layer, _tile, dir) => {
      dirs.push(dir);
    },
    describeBlockState(cell(state)),
    cacheBlockState(cell(state)),
    ...CENTER,
    { from: [0, 0, 0], to: [0, 0, 0], uvs: [], colors: [] },
  );
  assert.equal(count, 6);
  assert.deepEqual(dirs, ['north', 'south', 'west', 'east', 'down', 'up']);
};

const testCardinalTrimAndArmBits = (): void => {
  assert.deepEqual(CARDINALS, ['north', 'south', 'east', 'west']);
  for (const e of EXPECTED.slice(0, 4)) {
    if (e.dir === 'up' || e.dir === 'down') continue;
    assert.deepEqual(OUTWARD[e.dir], [e.normal[0], e.normal[2]]);
    assert.equal(OPPOSITE[e.dir], e.opposite);
    assert.deepEqual(PERP_DIRS[e.dir], e.axes[0] === 2 ? ['west', 'east'] : ['north', 'south']);
    const mask = EXPECTED.find((f) => f.dir === e.opposite)!.bit;
    for (const block of ['oak_fence', 'iron_bars', 'cobblestone_wall']) {
      const state = `minecraft:${block}[${e.dir}=${block === 'cobblestone_wall' ? 'low' : 'true'}]`;
      const cached = cacheBlockState(cell(state));
      const boxes = shapeBoxSpecs(describeBlockState(cell(state)), cached.parsed, cached.facing);
      assert.ok(boxes.length > 1);
      assert.ok(
        boxes.slice(1).every((arm) => arm.skipMask === mask),
        `${block} ${e.dir}`,
      );
    }
    const spec: { from: [number, number, number]; to: [number, number, number] } = {
      from: [0, 0, 0],
      to: [0, 0, 0],
    };
    writeOutwardBoxSpec(spec, e.dir, 2, 5, 3, 11, 4, 12, 'stone');
    const [n, u] = e.axes;
    assert.deepEqual([spec.from[n], spec.to[n]], e.normal[n] > 0 ? [18, 21] : [-5, -2]);
    assert.deepEqual([spec.from[u], spec.to[u], spec.from[1], spec.to[1]], [3, 11, 4, 12]);
  }
};

const interiorBox = (id: string, from: Vec3, to: Vec3): SubVoxelBoxIR => ({
  id,
  from_16: from,
  to_16: to,
  collides: true,
  contactShade: false,
  lightSource: false,
  tile_id: 'stone',
  layer: 'opaque',
});
const TARGET = interiorBox('target', [16, 16, 16], [32, 48, 64]);

// Adjacent unequal rectangles share exactly one face; gap and partial coverage must not cull.
const coverFor = (e: ExpectedFrame, gap: number, partial: boolean): SubVoxelBoxIR => {
  const [n, u] = e.axes;
  const from: [number, number, number] = [...TARGET.from_16];
  const to: [number, number, number] = [...TARGET.to_16];
  if (e.normal[n] > 0) {
    from[n] = to[n] + gap;
    to[n] = from[n] + 16;
  } else {
    to[n] = from[n] - gap;
    from[n] = to[n] - 16;
  }
  if (partial) from[u] += 8;
  return interiorBox('cover', from, to);
};

const testInteriorCulling = (): void => {
  for (const e of EXPECTED) {
    const [, u, v] = e.axes;
    const a0 = TARGET.from_16[u],
      b0 = TARGET.from_16[v];
    for (const [gap, partial] of [
      [0, false],
      [1, false],
      [0, true],
    ] as const) {
      const ctx = {
        occ: buildInteriorOcclusionCtx(gridOf(), 5),
        hw: 2.5,
        hd: 2.5,
        maxY: 5,
        floorY: 0,
        faceNeighbors: indexOpaqueBoxFaces([TARGET, coverFor(e, gap, partial)]),
      };
      assert.equal(
        isSubQuadOccluded(ctx, TARGET, e.dir, 48, a0, a0 + 16, b0, b0 + 16),
        gap === 0 && !partial,
        `interior ${e.dir} gap=${gap} partial=${partial}`,
      );
    }
  }
};

const cubeOf = (box: SubVoxelBoxIR): CubeNode => {
  const face = { enabled: true, textureId: 'atlas', uv: [0, 0, 1, 1] as const };
  return {
    id: box.id,
    name: box.id,
    kind: 'cube',
    geometryMode: 'axis-box',
    parentId: null,
    visible: true,
    bounds: { from: box.from_16, to: box.to_16 },
    transform: IDENTITY_TRANSFORM,
    inflate: 0,
    mirror: false,
    boxUv: false,
    faces: { north: face, south: face, east: face, west: face, up: face, down: face },
  };
};

const testExportCulling = (): void => {
  const base = createProjectDocument({
    id: 'faces',
    name: 'faces',
    revision: 'r1',
    createdAt: '2026-01-01T00:00:00.000Z',
  });
  const textures = {
    atlas: {
      id: 'atlas',
      name: 'atlas',
      width: 1,
      height: 1,
      source: { bucket: 'test', key: 'atlas.png', contentType: 'image/png', contentHash: 'x' },
      visible: true,
      sampling: 'nearest',
      colorSpace: 'srgb',
      renderMode: 'default',
      renderSides: 'auto',
      raster: { background: '#ffffff', backgroundAlpha: 255, canvasDetails: [] },
    },
  } as const;
  for (const e of EXPECTED) {
    for (const [gap, partial] of [
      [0, false],
      [1, false],
      [0, true],
    ] as const) {
      const document = {
        ...base,
        textures,
        scene: {
          roots: ['target', 'cover'],
          nodes: { target: cubeOf(TARGET), cover: cubeOf(coverFor(e, gap, partial)) },
        },
      };
      const occluded = compileOpaqueCubeFaceOcclusion(document, { groupLooseCubes: true });
      assert.deepEqual(
        [...(occluded.get('target') ?? [])],
        gap === 0 && !partial ? [e.dir] : [],
        `export ${e.dir} gap=${gap} partial=${partial}`,
      );
    }
  }
};

testCanonicalFrame();
testSubBlockUvContinuity();
testQuadParity();
testBoundaryCullAndSkip();
testGridShapeOrder();
testCardinalTrimAndArmBits();
testInteriorCulling();
testExportCulling();
