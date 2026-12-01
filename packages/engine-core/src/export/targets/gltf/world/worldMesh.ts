import type { WorldCompiledCave, WorldProduct } from '../../../../compiler/world/contract';
import { GltfBinaryWriter } from '../mesh/binary';
import type { GltfDocument } from '../contract';
import { buildGlb } from '../mesh/glb';
import { compileGltfPrimitive } from '../mesh/primitive';
import { atlasTileColorAtUv, atlasTileUvRect, type TerrainAtlasTile } from './worldAtlas';
import {
  emitCaveInteriorQuads,
  emitExplicitBridgeGeometry,
  emitRiserSpan,
  sampleVoxelColumn,
} from './worldFeatures';
import {
  emitWaterSurface,
  mergeGreedyMeshBuffers,
  pushGreedyQuad as pushQuad,
  type GreedyMeshBuffers,
  type VoxelColumnSample as ColumnSample,
} from './worldWater';

export { mergeGreedyMeshBuffers, type GreedyMeshBuffers };

const columnAoAtCorner = (
  cols: readonly number[],
  stride: number,
  cx: number,
  cz: number,
  h: number,
): number => {
  let occ = 0;
  for (let dz = -1; dz <= 0; dz += 1) {
    for (let dx = -1; dx <= 0; dx += 1) {
      const nx = cx + dx;
      const nz = cz + dz;
      if (nx >= 0 && nz >= 0 && nx < stride && nz < stride && cols[nz * stride + nx]! > h) occ += 1;
    }
  }
  return 1 - occ * 0.12;
};

const cornerAoTuple = (
  heights: readonly number[],
  n: number,
  x: number,
  z: number,
  h: number,
): readonly [number, number, number, number] => [
  columnAoAtCorner(heights, n, x, z, h),
  columnAoAtCorner(heights, n, x, z + 1, h),
  columnAoAtCorner(heights, n, x + 1, z + 1, h),
  columnAoAtCorner(heights, n, x + 1, z, h),
];

const measureGreedyRow = (
  cols: readonly ColumnSample[],
  visited: Uint8Array,
  n: number,
  x: number,
  z: number,
  key: string,
): number => {
  let w = 1;
  while (x + w < n && !visited[z * n + x + w] && cols[z * n + x + w]!.key === key) w += 1;
  return w;
};

const canExtendGreedyRect = (
  cols: readonly ColumnSample[],
  visited: Uint8Array,
  n: number,
  x: number,
  z: number,
  w: number,
  key: string,
): boolean => {
  for (let dx = 0; dx < w; dx += 1) {
    const idx = z * n + x + dx;
    if (visited[idx] || cols[idx]!.key !== key) return false;
  }
  return true;
};

const emitGreedyTopQuad = (
  cols: readonly ColumnSample[],
  heights: readonly number[],
  visited: Uint8Array,
  n: number,
  x: number,
  z: number,
  originX: number,
  originZ: number,
  stepM: number,
  buf: GreedyMeshBuffers,
): void => {
  const c = cols[z * n + x]!;
  const w = measureGreedyRow(cols, visited, n, x, z, c.key);
  let d = 1;
  while (z + d < n && canExtendGreedyRect(cols, visited, n, x, z + d, w, c.key)) d += 1;
  for (let dz = 0; dz < d; dz += 1) {
    for (let dx = 0; dx < w; dx += 1) visited[(z + dz) * n + (x + dx)] = 1;
  }
  const [x0, x1] = [originX + x * stepM, originX + (x + w) * stepM];
  const [z0, z1] = [originZ + z * stepM, originZ + (z + d) * stepM];
  const [u0, v0, u1, v1] = atlasTileUvRect(c.tile);
  pushQuad(
    buf,
    [
      [x0, c.h, z0],
      [x0, c.h, z1],
      [x1, c.h, z1],
      [x1, c.h, z0],
    ],
    [0, 1, 0],
    [
      [u0, v0],
      [u0, v1],
      [u1, v1],
      [u1, v0],
    ],
    cornerAoTuple(heights, n, x, z, c.h),
    c.rgb,
  );
};

const greedyTopFaces = (
  cols: readonly ColumnSample[],
  heights: readonly number[],
  n: number,
  originX: number,
  originZ: number,
  stepM: number,
  buf: GreedyMeshBuffers,
): void => {
  const visited = new Uint8Array(n * n);
  for (let z = 0; z < n; z += 1) {
    for (let x = 0; x < n; x += 1) {
      if (!visited[z * n + x])
        emitGreedyTopQuad(cols, heights, visited, n, x, z, originX, originZ, stepM, buf);
    }
  }
};

interface RiserDir {
  readonly dx: number;
  readonly dz: number;
  readonly axis: 'x' | 'z';
  readonly sign: 1 | -1;
}

const riserYBot = (
  product: WorldProduct,
  cols: readonly ColumnSample[],
  n: number,
  originX: number,
  originZ: number,
  stepM: number,
  skirtDepth: number,
  lx: number,
  lz: number,
  d: RiserDir,
): number => {
  const nlx = lx + d.dx;
  const nlz = lz + d.dz;
  const nbH =
    nlx >= 0 && nlz >= 0 && nlx < n && nlz < n
      ? cols[nlz * n + nlx]!.h
      : sampleVoxelColumn(product, originX + (nlx + 0.5) * stepM, originZ + (nlz + 0.5) * stepM).h;
  const onEdge = nlx < 0 || nlz < 0 || nlx >= n || nlz >= n;
  return onEdge ? Math.min(nbH, cols[lz * n + lx]!.h - skirtDepth) : nbH;
};

const segDistSq2d = (
  wx: number,
  wz: number,
  ax: number,
  az: number,
  bx: number,
  bz: number,
): number => {
  const [abx, abz] = [bx - ax, bz - az];
  const lenSq = abx * abx + abz * abz;
  const t =
    lenSq > 1e-6 ? Math.max(0, Math.min(1, ((wx - ax) * abx + (wz - az) * abz) / lenSq)) : 0;
  const dx = wx - (ax + abx * t);
  const dz = wz - (az + abz * t);
  return dx * dx + dz * dz;
};

const mergeCutIntervals = (
  raw: readonly (readonly [number, number])[],
): readonly (readonly [number, number])[] => {
  if (raw.length <= 1) return raw;
  const sorted = [...raw].sort((a, b) => a[0] - b[0]);
  const merged: [number, number][] = [[sorted[0]![0], sorted[0]![1]]];
  for (let i = 1; i < sorted.length; i += 1) {
    const cur = sorted[i]!;
    const last = merged[merged.length - 1]!;
    if (cur[0] <= last[1]) last[1] = Math.max(last[1], cur[1]);
    else merged.push([cur[0], cur[1]]);
  }
  return merged;
};

const findCaveRiserCuts = (
  caves: readonly WorldCompiledCave[],
  wx: number,
  wz: number,
): readonly (readonly [number, number])[] => {
  const hits: [number, number][] = [];
  for (const cave of caves) {
    for (let i = 1; i < cave.segments.length; i += 1) {
      const a = cave.segments[i - 1]!;
      const b = cave.segments[i]!;
      if (b.breakBefore) continue;
      const r = Math.max(0.5, Math.max(a.radius, b.radius) - 0.05);
      if (segDistSq2d(wx, wz, a.center[0], a.center[2], b.center[0], b.center[2]) <= r * r) {
        hits.push([Math.min(a.floorY, b.floorY), Math.max(a.ceilingY, b.ceilingY)]);
      }
    }
  }
  return mergeCutIntervals(hits);
};

const riserCutKey = (cuts: readonly (readonly [number, number])[]): string =>
  cuts.map(([a, b]) => `${a}:${b}`).join(',');

const emitCarvedRiser = (
  buf: GreedyMeshBuffers,
  axis: 'x' | 'z',
  sign: 1 | -1,
  fixedCoord: number,
  startCoord: number,
  spanLen: number,
  yBot: number,
  yTop: number,
  topTile: TerrainAtlasTile,
  cuts: readonly (readonly [number, number])[],
): void => {
  let cursor = yBot;
  for (const [cutBot, cutTop] of cuts) {
    if (cutTop <= cursor || cutBot >= yTop) continue;
    if (cutBot > cursor) {
      emitRiserSpan(buf, axis, sign, fixedCoord, startCoord, spanLen, cursor, cutBot, topTile);
    }
    cursor = Math.max(cursor, cutTop);
  }
  if (cursor < yTop) {
    emitRiserSpan(buf, axis, sign, fixedCoord, startCoord, spanLen, cursor, yTop, topTile);
  }
};

const riserCellCoords = (
  originX: number,
  originZ: number,
  stepM: number,
  d: RiserDir,
  u: number,
  v: number,
): readonly [number, number] => {
  const fixed = (d.axis === 'x' ? originX : originZ) + (u + (d.sign > 0 ? 1 : 0)) * stepM;
  const along = (d.axis === 'x' ? originZ : originX) + (v + 0.5) * stepM;
  return d.axis === 'x' ? [fixed, along] : [along, fixed];
};

const measureRiserSpan = (
  product: WorldProduct,
  cols: readonly ColumnSample[],
  n: number,
  originX: number,
  originZ: number,
  stepM: number,
  skirtDepth: number,
  d: RiserDir,
  u: number,
  v: number,
  h: number,
  yBot: number,
  key: string,
  cutKey: string,
): number => {
  let span = 1;
  while (v + span < n) {
    const nlx = d.axis === 'x' ? u : v + span;
    const nlz = d.axis === 'x' ? v + span : u;
    const nc = cols[nlz * n + nlx]!;
    const nyBot = riserYBot(product, cols, n, originX, originZ, stepM, skirtDepth, nlx, nlz, d);
    const [rwx, rwz] = riserCellCoords(originX, originZ, stepM, d, u, v + span);
    const nCut = riserCutKey(findCaveRiserCuts(product.caves, rwx, rwz));
    if (nc.h !== h || nyBot !== yBot || nc.key !== key || nCut !== cutKey) break;
    span += 1;
  }
  return span;
};

const emitRiserLine = (
  product: WorldProduct,
  cols: readonly ColumnSample[],
  n: number,
  originX: number,
  originZ: number,
  stepM: number,
  skirtDepth: number,
  d: RiserDir,
  u: number,
  buf: GreedyMeshBuffers,
): void => {
  let v = 0;
  while (v < n) {
    const lx = d.axis === 'x' ? u : v;
    const lz = d.axis === 'x' ? v : u;
    const c = cols[lz * n + lx]!;
    const yBot = riserYBot(product, cols, n, originX, originZ, stepM, skirtDepth, lx, lz, d);
    if (c.h <= yBot) {
      v += 1;
      continue;
    }
    const [rwx, rwz] = riserCellCoords(originX, originZ, stepM, d, u, v);
    const cuts = findCaveRiserCuts(product.caves, rwx, rwz);
    const span = measureRiserSpan(
      product,
      cols,
      n,
      originX,
      originZ,
      stepM,
      skirtDepth,
      d,
      u,
      v,
      c.h,
      yBot,
      c.key,
      riserCutKey(cuts),
    );
    const fixed = (d.axis === 'x' ? originX : originZ) + (u + (d.sign > 0 ? 1 : 0)) * stepM;
    const start = (d.axis === 'x' ? originZ : originX) + v * stepM;
    emitCarvedRiser(buf, d.axis, d.sign, fixed, start, span * stepM, yBot, c.h, c.tile, cuts);
    v += span;
  }
};

const appendRegionFeatures = (
  product: WorldProduct,
  originX: number,
  originZ: number,
  spanM: number,
  terrain: GreedyMeshBuffers,
): void => {
  const inBox = (x: number, z: number) =>
    x >= originX && x < originX + spanM && z >= originZ && z < originZ + spanM;
  for (const b of product.bridges) {
    if (inBox(b.position[0], b.position[2])) emitExplicitBridgeGeometry(b, terrain);
  }
  for (const cave of product.caves) {
    emitCaveInteriorQuads(cave, terrain, originX, originZ, spanM);
  }
};

/** Builds a greedy-meshed PBR voxel terrain mesh (with strata, lips, caves, and explicit bridges). */
export const buildGreedyVoxelRegionMesh = (
  product: WorldProduct,
  originX: number,
  originZ: number,
  spanM: number,
  stepM: number,
  skirtDepth: number,
): {
  readonly terrain: GreedyMeshBuffers;
  readonly water: GreedyMeshBuffers | null;
} => {
  const n = Math.max(1, Math.round(spanM / stepM));
  const actualStep = spanM / n;
  const cols: ColumnSample[] = new Array(n * n);
  const heights: number[] = new Array(n * n);
  for (let lz = 0; lz < n; lz += 1) {
    const wz = originZ + (lz + 0.5) * actualStep;
    for (let lx = 0; lx < n; lx += 1) {
      const sample = sampleVoxelColumn(product, originX + (lx + 0.5) * actualStep, wz);
      cols[lz * n + lx] = sample;
      heights[lz * n + lx] = sample.h;
    }
  }
  const terrain: GreedyMeshBuffers = {
    positions: [],
    normals: [],
    uvs: [],
    colors: [],
    indices: [],
  };
  greedyTopFaces(cols, heights, n, originX, originZ, actualStep, terrain);
  const dirs: readonly RiserDir[] = [
    { dx: 1, dz: 0, axis: 'x', sign: 1 },
    { dx: -1, dz: 0, axis: 'x', sign: -1 },
    { dx: 0, dz: 1, axis: 'z', sign: 1 },
    { dx: 0, dz: -1, axis: 'z', sign: -1 },
  ];
  for (const d of dirs) {
    for (let u = 0; u < n; u += 1)
      emitRiserLine(product, cols, n, originX, originZ, actualStep, skirtDepth, d, u, terrain);
  }
  appendRegionFeatures(product, originX, originZ, spanM, terrain);
  return {
    terrain,
    water: emitWaterSurface(product, cols, n, originX, originZ, actualStep),
  };
};

/** Builds a single 1-draw-call macro voxel horizon mesh (`world_horizon.glb`). */
export const buildWorldHorizonGlb = (product: WorldProduct): Uint8Array => {
  const hf = product.heightfield;
  const stepM = Math.max(8, Math.min(16, Math.round(hf.size / 32)));
  const reg = buildGreedyVoxelRegionMesh(
    product,
    -hf.size * 0.5,
    -hf.size * 0.5,
    hf.size,
    stepM,
    4,
  );
  for (let i = 0; i < reg.terrain.positions.length / 3; i += 1) {
    const [tr, tg, tb] = atlasTileColorAtUv(reg.terrain.uvs[i * 2]!, reg.terrain.uvs[i * 2 + 1]!);
    reg.terrain.colors[i * 4] = reg.terrain.colors[i * 4]! * tr;
    reg.terrain.colors[i * 4 + 1] = reg.terrain.colors[i * 4 + 1]! * tg;
    reg.terrain.colors[i * 4 + 2] = reg.terrain.colors[i * 4 + 2]! * tb;
  }
  const merged = mergeGreedyMeshBuffers(reg.terrain, reg.water);
  const writer = new GltfBinaryWriter(false);
  const prim = compileGltfPrimitive(
    writer,
    merged.positions,
    merged.normals,
    undefined,
    undefined,
    0,
    merged.indices,
    merged.colors,
  );
  const bin = writer.toUint8Array();
  const doc: GltfDocument = {
    asset: { version: '2.0', generator: 'ashfox engine core' },
    scene: 0,
    scenes: [{ name: `${product.id}_horizon`, nodes: [0] }],
    nodes: [{ name: `${product.id}_horizon`, mesh: 0 }],
    buffers: [{ byteLength: bin.byteLength }],
    bufferViews: writer.state.bufferViews,
    accessors: writer.state.accessors,
    meshes: [{ name: `${product.id}_horizon`, primitives: [prim] }],
    materials: [
      {
        name: 'world_horizon',
        pbrMetallicRoughness: { metallicFactor: 0, roughnessFactor: 0.94 },
      },
    ],
  };
  return buildGlb(doc, bin);
};
