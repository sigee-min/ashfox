import type { WorldProduct } from '../../../../compiler/world/contract';
import { worldHorizonStep } from '../../../../project/world/limits';
import { GltfBinaryWriter } from '../mesh/binary';
import type { GltfDocument } from '../contract';
import { buildGlb } from '../mesh/glb';
import { compileGltfPrimitive } from '../mesh/primitive';
import { linearVertexColors } from '../../../../textures/vertexColor';
import { ATLAS_TILE_ROTATABLE, ATLAS_TILE_UV_RECTS, atlasTileColorAtUv } from './worldAtlas';
import {
  ensureChunkColumnScratch,
  fillChunkColumnScratch,
  type ChunkColumnScratch,
} from './worldColumns';
import { emitCaveInteriorQuads, emitExplicitBridgeGeometry } from './worldFeatures';
import { RISER_DIRS, emitRiserLine } from './worldRisers';
import { pushQuadFlat, type GreedyMeshBuffers } from './worldBuffer';
import { emitWaterSurfaceFromArrays } from './worldWater';
import { buildWaterMaterialSlots, compileWaterPrimitive } from './worldWaterLook';

let chunkScratch: ChunkColumnScratch | null = null;

const columnAoAtCorner = (
  heights: Float32Array,
  stride: number,
  cx: number,
  cz: number,
  h: number,
): number => {
  let occ = 0;
  for (let dz = -1; dz <= 0; dz += 1) {
    const nz = cz + dz;
    if (nz < 0 || nz >= stride) continue;
    const row = nz * stride;
    for (let dx = -1; dx <= 0; dx += 1) {
      const nx = cx + dx;
      if (nx >= 0 && nx < stride && heights[row + nx]! > h) occ += 1;
    }
  }
  return 1 - occ * 0.12;
};

const measureGreedyRow = (
  scratch: ChunkColumnScratch,
  n: number,
  x: number,
  z: number,
  h: number,
  key: number,
): number => {
  const { heights, keys, visited } = scratch;
  const rowBase = z * n + x;
  let w = 1;
  while (
    x + w < n &&
    !visited[rowBase + w] &&
    heights[rowBase + w] === h &&
    keys[rowBase + w] === key
  ) {
    w += 1;
  }
  return w;
};

const canExtendGreedyRect = (
  scratch: ChunkColumnScratch,
  n: number,
  x: number,
  z: number,
  w: number,
  h: number,
  key: number,
): boolean => {
  const { heights, keys, visited } = scratch;
  const rowBase = z * n + x;
  for (let dx = 0; dx < w; dx += 1) {
    const idx = rowBase + dx;
    if (visited[idx] || heights[idx] !== h || keys[idx] !== key) return false;
  }
  return true;
};

const emitTopSubQuad = (
  scratch: ChunkColumnScratch,
  n: number,
  h: number,
  sx: number,
  sz: number,
  sw: number,
  sd: number,
  originX: number,
  originZ: number,
  stepM: number,
  uv: readonly number[],
  r: number,
  g: number,
  b: number,
  buf: GreedyMeshBuffers,
): void => {
  const x0 = originX + sx * stepM;
  const x1 = originX + (sx + sw) * stepM;
  const z0 = originZ + sz * stepM;
  const z1 = originZ + (sz + sd) * stepM;
  pushQuadFlat(
    buf,
    x0,
    h,
    z0,
    x0,
    h,
    z1,
    x1,
    h,
    z1,
    x1,
    h,
    z0,
    0,
    1,
    0,
    uv[0]!,
    uv[1]!,
    uv[2]!,
    uv[3]!,
    uv[4]!,
    uv[5]!,
    uv[6]!,
    uv[7]!,
    columnAoAtCorner(scratch.heights, n, sx, sz, h),
    columnAoAtCorner(scratch.heights, n, sx, sz + sd, h),
    columnAoAtCorner(scratch.heights, n, sx + sw, sz + sd, h),
    columnAoAtCorner(scratch.heights, n, sx + sw, sz, h),
    r,
    g,
    b,
  );
};

// Deterministic quarter-turn per world tile: breaks the 1-tile repeat of isotropic ground tiles.
const tileQuarterTurn = (tx: number, tz: number): number => {
  let v = (Math.imul(tx, 73856093) ^ Math.imul(tz, 19349663)) >>> 0;
  v = Math.imul(v ^ (v >>> 15), 0x2c1b3c6d) >>> 0;
  return (v ^ (v >>> 12)) & 3;
};

// Tile-local (a, b) in [0, 1]^2 rotated by `turn` quarter turns about the tile centre.
const rotateTileLocal = (a: number, b: number, turn: number): readonly [number, number] =>
  turn === 1 ? [b, 1 - a] : turn === 2 ? [1 - a, 1 - b] : turn === 3 ? [1 - b, a] : [a, b];

// Atlas UVs for a sub-quad's corners (x0z0, x0z1, x1z1, x1z0) given tile-local [a0, b0, a1, b1].
const fillTileUv = (
  uv: number[],
  tile: number,
  [a0, b0, a1, b1]: readonly [number, number, number, number],
  turn: number,
): void => {
  const off = tile * 4;
  const u0 = ATLAS_TILE_UV_RECTS[off]!;
  const v0 = ATLAS_TILE_UV_RECTS[off + 1]!;
  const du = ATLAS_TILE_UV_RECTS[off + 2]! - u0;
  const dv = ATLAS_TILE_UV_RECTS[off + 3]! - v0;
  const corners = [a0, b0, a0, b1, a1, b1, a1, b0];
  for (let c = 0; c < 8; c += 2) {
    const [ra, rb] = rotateTileLocal(corners[c]!, corners[c + 1]!, turn);
    uv[c] = u0 + du * ra;
    uv[c + 1] = v0 + dv * rb;
  }
};

/**
 * Top faces map one atlas tile per `tileM` world metres, anchored to the world grid: sub-quads split
 * at world tile boundaries and continue the tile where the neighbouring cell left off, so greedy
 * rects never restart the texture mid-tile. Isotropic tiles get a hashed 0/90/180/270 turn.
 */
const emitTopRectQuad = (
  scratch: ChunkColumnScratch,
  n: number,
  x: number,
  z: number,
  w: number,
  d: number,
  originX: number,
  originZ: number,
  stepM: number,
  buf: GreedyMeshBuffers,
): void => {
  const idx = z * n + x;
  const h = scratch.heights[idx]!;
  const tile = scratch.tiles[idx]!;
  const rotatable = ATLAS_TILE_ROTATABLE[tile] === 1;
  const cOff = idx * 3;
  const [r, g, b] = [scratch.rgb[cOff]!, scratch.rgb[cOff + 1]!, scratch.rgb[cOff + 2]!];
  const tileM = Math.max(2, stepM);
  const cells = Math.max(1, Math.round(tileM / stepM));
  const [ax0, az0] = [Math.round(originX / stepM) + x, Math.round(originZ / stepM) + z];
  const uv = new Array<number>(8);
  for (let dz = 0; dz < d;) {
    const inZ = (((az0 + dz) % cells) + cells) % cells;
    const sd = Math.min(cells - inZ, d - dz);
    const tz = Math.floor((az0 + dz) / cells);
    for (let dx = 0; dx < w;) {
      const inX = (((ax0 + dx) % cells) + cells) % cells;
      const sw = Math.min(cells - inX, w - dx);
      const turn = rotatable ? tileQuarterTurn(Math.floor((ax0 + dx) / cells), tz) : 0;
      fillTileUv(
        uv,
        tile,
        [inX / cells, inZ / cells, (inX + sw) / cells, (inZ + sd) / cells],
        turn,
      );
      emitTopSubQuad(
        scratch,
        n,
        h,
        x + dx,
        z + dz,
        sw,
        sd,
        originX,
        originZ,
        stepM,
        uv,
        r,
        g,
        b,
        buf,
      );
      dx += sw;
    }
    dz += sd;
  }
};

const emitGreedyTopQuad = (
  scratch: ChunkColumnScratch,
  n: number,
  x: number,
  z: number,
  originX: number,
  originZ: number,
  stepM: number,
  buf: GreedyMeshBuffers,
): void => {
  const idx = z * n + x;
  const h = scratch.heights[idx]!;
  const key = scratch.keys[idx]!;
  const w = measureGreedyRow(scratch, n, x, z, h, key);
  let d = 1;
  while (z + d < n && canExtendGreedyRect(scratch, n, x, z + d, w, h, key)) d += 1;
  const visited = scratch.visited;
  for (let dz = 0; dz < d; dz += 1) {
    const rowBase = (z + dz) * n + x;
    for (let dx = 0; dx < w; dx += 1) visited[rowBase + dx] = 1;
  }
  emitTopRectQuad(scratch, n, x, z, w, d, originX, originZ, stepM, buf);
};

const greedyTopFaces = (
  scratch: ChunkColumnScratch,
  n: number,
  originX: number,
  originZ: number,
  stepM: number,
  buf: GreedyMeshBuffers,
): void => {
  scratch.visited.fill(0, 0, n * n);
  for (let z = 0; z < n; z += 1) {
    const rowBase = z * n;
    for (let x = 0; x < n; x += 1) {
      if (!scratch.visited[rowBase + x]) {
        emitGreedyTopQuad(scratch, n, x, z, originX, originZ, stepM, buf);
      }
    }
  }
};

const appendRegionFeatures = (
  product: WorldProduct,
  originX: number,
  originZ: number,
  spanM: number,
  terrain: GreedyMeshBuffers,
): void => {
  for (const b of product.bridges) {
    emitExplicitBridgeGeometry(b, terrain, originX, originZ, spanM);
  }
  for (const cave of product.caves) {
    emitCaveInteriorQuads(cave, terrain, originX, originZ, spanM);
  }
};

/** One region's terrain mesh and its separate water mesh (null when dry). */
export interface GreedyVoxelRegion {
  readonly terrain: GreedyMeshBuffers;
  readonly water: GreedyMeshBuffers | null;
}

/** Builds a greedy-meshed PBR voxel terrain mesh (with strata, lips, caves, and explicit bridges). */
export const buildGreedyVoxelRegionMesh = (
  product: WorldProduct,
  originX: number,
  originZ: number,
  spanM: number,
  stepM: number,
  skirtDepth: number,
  riserTileM?: number,
): GreedyVoxelRegion => {
  const n = Math.max(1, Math.round(spanM / stepM));
  const actualStep = spanM / n;
  const scratch = (chunkScratch = ensureChunkColumnScratch(chunkScratch, n * n));
  fillChunkColumnScratch(product, originX, originZ, actualStep, n, scratch);
  const terrain: GreedyMeshBuffers = {
    positions: [],
    normals: [],
    uvs: [],
    colors: [],
    indices: [],
  };
  greedyTopFaces(scratch, n, originX, originZ, actualStep, terrain);
  for (const d of RISER_DIRS) {
    for (let u = 0; u < n; u += 1) {
      emitRiserLine(
        product,
        scratch,
        n,
        originX,
        originZ,
        actualStep,
        skirtDepth,
        d,
        u,
        terrain,
        riserTileM,
      );
    }
  }
  appendRegionFeatures(product, originX, originZ, spanM, terrain);
  return {
    terrain,
    water: emitWaterSurfaceFromArrays(
      product,
      scratch.heights,
      scratch.waterTops,
      n,
      originX,
      originZ,
      actualStep,
      scratch.visited,
    ),
  };
};

const HORIZON_TERRAIN_MATERIAL = {
  name: 'world_horizon',
  pbrMetallicRoughness: { metallicFactor: 0, roughnessFactor: 0.94 },
};

/**
 * Horizon water sits half a water quantum (0.25) below its level, so it never shares a plane with
 * chunk water (0.25 grid) or quantized terrain tops when the backdrop draws beneath loaded chunks.
 */
export const HORIZON_WATER_BIAS = -0.125;

const biasWaterHeight = (water: GreedyMeshBuffers): GreedyMeshBuffers => {
  const positions = water.positions.slice();
  for (let i = 1; i < positions.length; i += 3) positions[i] = positions[i]! + HORIZON_WATER_BIAS;
  return { ...water, positions };
};

const buildHorizonTileMesh = (
  product: WorldProduct,
  originX: number,
  originZ: number,
  stepM: number,
): GreedyVoxelRegion => {
  const reg = buildGreedyVoxelRegionMesh(
    product,
    originX,
    originZ,
    product.heightfield.chunkSize,
    stepM,
    4,
    Number.POSITIVE_INFINITY,
  );
  const vertCount = reg.terrain.positions.length / 3;
  for (let i = 0; i < vertCount; i += 1) {
    const [tr, tg, tb] = atlasTileColorAtUv(reg.terrain.uvs[i * 2]!, reg.terrain.uvs[i * 2 + 1]!);
    reg.terrain.colors[i * 4] = reg.terrain.colors[i * 4]! * tr;
    reg.terrain.colors[i * 4 + 1] = reg.terrain.colors[i * 4 + 1]! * tg;
    reg.terrain.colors[i * 4 + 2] = reg.terrain.colors[i * 4 + 2]! * tb;
  }
  return reg;
};

const emptyHorizonBuffer = (): GreedyMeshBuffers => ({
  positions: [],
  normals: [],
  uvs: [],
  colors: [],
  indices: [],
});

const appendHorizonPart = (
  dst: GreedyMeshBuffers,
  src: GreedyMeshBuffers,
  includeUvs: boolean,
): void => {
  const base = dst.positions.length / 3;
  for (const v of src.positions) dst.positions.push(v);
  for (const v of src.normals) dst.normals.push(v);
  if (includeUvs) {
    for (const v of src.uvs) dst.uvs.push(v);
  }
  for (const v of src.colors) dst.colors.push(v);
  for (const i of src.indices) dst.indices.push(i + base);
};

/**
 * Builds the macro voxel horizon (`world_horizon.glb`): one opaque terrain draw and, when the
 * world has water, one separate water node/mesh with the shared water material. It is meshed
 * one chunk footprint at a time so no horizon triangle crosses a chunk border and a runtime can
 * drop loaded chunk footprints cleanly.
 */
export const buildWorldHorizonGlb = (product: WorldProduct): Uint8Array => {
  const hf = product.heightfield;
  const stepM = Math.min(hf.chunkSize, worldHorizonStep(hf.size));
  const terrain = emptyHorizonBuffer();
  const waterBuf = emptyHorizonBuffer();
  for (let cz = 0; cz < hf.chunksPerAxis; cz += 1) {
    for (let cx = 0; cx < hf.chunksPerAxis; cx += 1) {
      const tile = buildHorizonTileMesh(
        product,
        -hf.size * 0.5 + cx * hf.chunkSize,
        -hf.size * 0.5 + cz * hf.chunkSize,
        stepM,
      );
      appendHorizonPart(terrain, tile.terrain, false);
      if (tile.water) appendHorizonPart(waterBuf, tile.water, true);
    }
  }
  const writer = new GltfBinaryWriter(false);
  const prim = compileGltfPrimitive(
    writer,
    terrain.positions,
    terrain.normals,
    undefined,
    undefined,
    0,
    terrain.indices,
    linearVertexColors(terrain.colors, 4),
  );
  const hasWater = waterBuf.positions.length > 0;
  const water = hasWater ? buildWaterMaterialSlots(writer, 0, 0, 0) : null;
  const waterPrim = hasWater
    ? compileWaterPrimitive(writer, biasWaterHeight(waterBuf), 1)
    : null;
  const bin = writer.toUint8Array();
  const name = `${product.id}_horizon`;
  const doc: GltfDocument = {
    asset: { version: '2.0', generator: 'ashfox engine core' },
    ...(water ? { extensionsUsed: ['KHR_materials_ior' as const] } : {}),
    scene: 0,
    scenes: [{ name, nodes: [0] }],
    nodes: [
      { name, mesh: 0, ...(waterPrim ? { children: [1] } : {}) },
      ...(waterPrim ? [{ name: `${name}_water`, mesh: 1 }] : []),
    ],
    buffers: [{ byteLength: bin.byteLength }],
    bufferViews: writer.state.bufferViews,
    accessors: writer.state.accessors,
    meshes: [
      { name, primitives: [prim] },
      ...(waterPrim ? [{ name: `${name}_water`, primitives: [waterPrim] }] : []),
    ],
    materials: [HORIZON_TERRAIN_MATERIAL, ...(water ? [water.material] : [])],
    ...(water
      ? { images: [water.image], textures: [water.texture], samplers: [water.sampler] }
      : {}),
  };
  return buildGlb(doc, bin);
};
