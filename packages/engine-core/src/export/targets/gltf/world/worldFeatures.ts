import type {
  WorldCompiledBridge,
  WorldCompiledCave,
  WorldProduct,
} from '../../../../compiler/world/contract';
import { GltfBinaryWriter } from '../mesh/binary';
import type { GltfDocument } from '../contract';
import { buildGlb } from '../mesh/glb';
import { compileGltfPrimitive } from '../mesh/primitive';
import { ATLAS_TILE_UV_RECTS, atlasTileIndex, atlasTileUvRect } from './worldAtlas';
import { pushGreedyQuad, pushQuadFlat, type GreedyMeshBuffers } from './worldWater';

const GRASS_TOP_IDX = atlasTileIndex('grass_top');
const GRASS_LIP_IDX = atlasTileIndex('grass_lip');
const MOSS_IDX = atlasTileIndex('moss');
const SNOW_TOP_IDX = atlasTileIndex('snow_top');
const SNOW_LIP_IDX = atlasTileIndex('snow_lip');
const DARK_BASALT_IDX = atlasTileIndex('dark_basalt');
const TERRACOTTA_IDX = atlasTileIndex('terracotta');
const ALPINE_ROCK_IDX = atlasTileIndex('alpine_rock');

/** Emits voxel bridge geometry ONLY when explicitly declared in `.ashfox`. */
export const emitExplicitBridgeGeometry = (
  bridge: WorldCompiledBridge,
  buf: GreedyMeshBuffers,
): void => {
  const [u0, v0, u1, v1] = atlasTileUvRect(
    bridge.style === 'timber' ? 'bridge_timber' : 'bridge_arch',
  );
  const [cx, cy, cz] = bridge.position;
  const [dx, dz] = bridge.direction;
  const [px, pz] = [-dz * bridge.width * 0.5, dx * bridge.width * 0.5];
  const [hx, hz] = [dx * bridge.span * 0.5, dz * bridge.span * 0.5];
  const y = cy + (bridge.style === 'arch' ? 0.9 : 0.3);
  pushGreedyQuad(
    buf,
    [
      [cx - hx - px, y, cz - hz - pz],
      [cx - hx + px, y, cz - hz + pz],
      [cx + hx + px, y, cz + hz + pz],
      [cx + hx - px, y, cz + hz - pz],
    ],
    [0, 1, 0],
    [
      [u0, v0],
      [u0, v1],
      [u1, v1],
      [u1, v0],
    ],
    [1, 1, 1, 1],
    [1, 1, 1],
  );
};

const caveSegmentPerp = (
  segments: WorldCompiledCave['segments'],
  idx: number,
): readonly [number, number] => {
  const cur = segments[idx]!;
  const prev = !cur.breakBefore && idx > 0 ? segments[idx - 1]! : cur;
  const nextCand = idx + 1 < segments.length ? segments[idx + 1]! : undefined;
  const next = nextCand && !nextCand.breakBefore ? nextCand : cur;
  const dx = next.center[0] - prev.center[0];
  const dz = next.center[2] - prev.center[2];
  const len = Math.hypot(dx, dz) || 1;
  return [(-dz / len) * cur.radius, (dx / len) * cur.radius];
};

const emitCaveWallQuads = (
  a: WorldCompiledCave['segments'][number],
  b: WorldCompiledCave['segments'][number],
  pA: readonly [number, number],
  pB: readonly [number, number],
  uv: readonly (readonly [number, number])[],
  buf: GreedyMeshBuffers,
  isTerminal: boolean,
): void => {
  const [dx, dz] = [b.center[0] - a.center[0], b.center[2] - a.center[2]];
  const len = Math.hypot(dx, dz) || 1;
  const [fx, fz] = [dx / len, dz / len];
  const [nx, nz] = [-fz, fx];
  const ao: readonly [number, number, number, number] = [0.65, 0.72, 0.72, 0.65];
  const rgb: readonly [number, number, number] = [0.82, 0.84, 0.9];
  pushGreedyQuad(
    buf,
    [
      [a.center[0] + pA[0], a.floorY, a.center[2] + pA[1]],
      [a.center[0] + pA[0], a.ceilingY, a.center[2] + pA[1]],
      [b.center[0] + pB[0], b.ceilingY, b.center[2] + pB[1]],
      [b.center[0] + pB[0], b.floorY, b.center[2] + pB[1]],
    ],
    [-nx, 0, -nz],
    uv,
    ao,
    rgb,
  );
  pushGreedyQuad(
    buf,
    [
      [a.center[0] - pA[0], a.floorY, a.center[2] - pA[1]],
      [b.center[0] - pB[0], b.floorY, b.center[2] - pB[1]],
      [b.center[0] - pB[0], b.ceilingY, b.center[2] - pB[1]],
      [a.center[0] - pA[0], a.ceilingY, a.center[2] - pA[1]],
    ],
    [nx, 0, nz],
    uv,
    ao,
    rgb,
  );
  if (isTerminal) {
    pushGreedyQuad(
      buf,
      [
        [b.center[0] - pB[0], b.floorY, b.center[2] - pB[1]],
        [b.center[0] + pB[0], b.floorY, b.center[2] + pB[1]],
        [b.center[0] + pB[0], b.ceilingY, b.center[2] + pB[1]],
        [b.center[0] - pB[0], b.ceilingY, b.center[2] - pB[1]],
      ],
      [-fx, 0, -fz],
      uv,
      ao,
      rgb,
    );
  }
};

/** Emits interior floor, ceiling, inward sidewalls, and terminal cap for carved caves. */
export const emitCaveInteriorQuads = (
  cave: WorldCompiledCave,
  buf: GreedyMeshBuffers,
  originX = -Infinity,
  originZ = -Infinity,
  spanM = Infinity,
): void => {
  const [u0, v0, u1, v1] = atlasTileUvRect('cave_stone');
  const uv: readonly (readonly [number, number])[] = [
    [u0, v0],
    [u0, v1],
    [u1, v1],
    [u1, v0],
  ];
  for (let i = 1; i < cave.segments.length; i += 1) {
    const a = cave.segments[i - 1]!;
    const b = cave.segments[i]!;
    if (b.breakBefore) continue;
    const mx = (a.center[0] + b.center[0]) * 0.5;
    const mz = (a.center[2] + b.center[2]) * 0.5;
    if (mx < originX || mx >= originX + spanM || mz < originZ || mz >= originZ + spanM) continue;
    const pA = caveSegmentPerp(cave.segments, i - 1);
    const pB = caveSegmentPerp(cave.segments, i);
    pushGreedyQuad(
      buf,
      [
        [a.center[0] - pA[0], a.floorY, a.center[2] - pA[1]],
        [a.center[0] + pA[0], a.floorY, a.center[2] + pA[1]],
        [b.center[0] + pB[0], b.floorY, b.center[2] + pB[1]],
        [b.center[0] - pB[0], b.floorY, b.center[2] - pB[1]],
      ],
      [0, 1, 0],
      uv,
      [0.75, 0.75, 0.75, 0.75],
      [0.9, 0.9, 0.95],
    );
    pushGreedyQuad(
      buf,
      [
        [a.center[0] + pA[0], a.ceilingY, a.center[2] + pA[1]],
        [a.center[0] - pA[0], a.ceilingY, a.center[2] - pA[1]],
        [b.center[0] - pB[0], b.ceilingY, b.center[2] - pB[1]],
        [b.center[0] + pB[0], b.ceilingY, b.center[2] + pB[1]],
      ],
      [0, -1, 0],
      uv,
      [0.65, 0.65, 0.65, 0.65],
      [0.85, 0.85, 0.9],
    );
    const runEnd = i === cave.segments.length - 1 || Boolean(cave.segments[i + 1]?.breakBefore);
    emitCaveWallQuads(a, b, pA, pB, uv, buf, runEnd);
  }
};

const emitRiserSubQuad = (
  buf: GreedyMeshBuffers,
  isX: boolean,
  sign: 1 | -1,
  fixedCoord: number,
  a: number,
  b: number,
  cy: number,
  cy1: number,
  u0: number,
  uEnd: number,
  vTop: number,
  v1: number,
  shade: number,
): void => {
  const [ax, az] = [isX ? fixedCoord : a, isX ? a : fixedCoord];
  const [bx, bz] = [isX ? fixedCoord : b, isX ? b : fixedCoord];
  pushGreedyQuad(
    buf,
    [
      [ax, cy, az],
      [bx, cy, bz],
      [bx, cy1, bz],
      [ax, cy1, az],
    ],
    [isX ? sign : 0, 0, isX ? 0 : sign],
    [
      [u0, v1],
      [uEnd, v1],
      [uEnd, vTop],
      [u0, vTop],
    ],
    [0.72, 0.72, 0.96, 0.96],
    [shade, shade, shade],
  );
};

const emitRiserRow = (
  buf: GreedyMeshBuffers,
  isX: boolean,
  sign: 1 | -1,
  fixedCoord: number,
  startCoord: number,
  spanLen: number,
  cy: number,
  cy1: number,
  u0: number,
  du: number,
  vTop: number,
  v1: number,
  shade: number,
  tileM: number,
): void => {
  for (let off = 0; off < spanLen - 1e-5; off += tileM) {
    const subLen = Math.min(tileM, spanLen - off);
    const s0 = startCoord + off;
    const s1 = s0 + subLen;
    const a = isX === sign > 0 ? s1 : s0;
    const b = a === s1 ? s0 : s1;
    const uEnd = u0 + du * (subLen / tileM);
    emitRiserSubQuad(buf, isX, sign, fixedCoord, a, b, cy, cy1, u0, uEnd, vTop, v1, shade);
  }
};

const emitRiserBandByTileIdx = (
  buf: GreedyMeshBuffers,
  axis: 'x' | 'z',
  sign: 1 | -1,
  fixedCoord: number,
  startCoord: number,
  spanLen: number,
  yBot: number,
  yTop: number,
  tileIdx: number,
  shade: number,
  tileM: number,
  isLip: boolean,
): void => {
  const uvOff = tileIdx * 4;
  const u0 = ATLAS_TILE_UV_RECTS[uvOff]!;
  const v0 = ATLAS_TILE_UV_RECTS[uvOff + 1]!;
  const du = ATLAS_TILE_UV_RECTS[uvOff + 2]! - u0;
  const v1 = ATLAS_TILE_UV_RECTS[uvOff + 3]!;
  const dv = v1 - v0;
  const isX = axis === 'x';
  const vStep = isLip ? yTop - yBot : tileM;
  for (let cy = yBot; cy < yTop - 1e-5; cy += vStep) {
    const cy1 = Math.min(yTop, cy + vStep);
    const vTop = isLip ? v0 : v1 - dv * ((cy1 - cy) / tileM);
    emitRiserRow(
      buf,
      isX,
      sign,
      fixedCoord,
      startCoord,
      spanLen,
      cy,
      cy1,
      u0,
      du,
      vTop,
      v1,
      shade,
      tileM,
    );
  }
};

/** Emits texel-invariant terrain riser spans partitioned into lip and cliff strata bands. */
export const emitRiserSpanByTile = (
  buf: GreedyMeshBuffers,
  axis: 'x' | 'z',
  sign: 1 | -1,
  fixedCoord: number,
  startCoord: number,
  spanLen: number,
  yBot: number,
  yTop: number,
  topTileIdx: number,
  tileM = 2,
): void => {
  const hasLip =
    yTop - yBot >= 1 &&
    (topTileIdx === GRASS_TOP_IDX || topTileIdx === MOSS_IDX || topTileIdx === SNOW_TOP_IDX);
  const lowerTop = hasLip ? yTop - 1 : yTop;
  if (hasLip) {
    const lipIdx = topTileIdx === SNOW_TOP_IDX ? SNOW_LIP_IDX : GRASS_LIP_IDX;
    emitRiserBandByTileIdx(
      buf,
      axis,
      sign,
      fixedCoord,
      startCoord,
      spanLen,
      lowerTop,
      yTop,
      lipIdx,
      1,
      tileM,
      true,
    );
  }
  if (lowerTop > yBot) {
    const strataBand = (Math.floor(lowerTop / 4) & 1) === 0 ? 0.98 : 0.88;
    const cliffIdx =
      lowerTop - yBot >= 2
        ? DARK_BASALT_IDX
        : topTileIdx === TERRACOTTA_IDX
          ? TERRACOTTA_IDX
          : ALPINE_ROCK_IDX;
    emitRiserBandByTileIdx(
      buf,
      axis,
      sign,
      fixedCoord,
      startCoord,
      spanLen,
      yBot,
      lowerTop,
      cliffIdx,
      strataBand,
      tileM,
      false,
    );
  }
};

const emitFlatCanopyQuad = (
  buf: GreedyMeshBuffers,
  x0: number,
  x1: number,
  y: number,
  z0: number,
  z1: number,
  r: number,
  g: number,
  b: number,
  alpha: number,
): void => {
  pushQuadFlat(
    buf,
    x0,
    y,
    z0,
    x0,
    y,
    z1,
    x1,
    y,
    z1,
    x1,
    y,
    z0,
    0,
    1,
    0,
    0,
    0,
    0,
    1,
    1,
    1,
    1,
    0,
    1,
    1,
    1,
    1,
    r,
    g,
    b,
    alpha,
  );
};

const emitValleyMistQuad = (
  buf: GreedyMeshBuffers,
  half: number,
  y: number,
  density: number,
): void => {
  const mistAlpha = Math.max(0, Math.min(1, density));
  const tint = 0.86 + mistAlpha * 0.14;
  emitFlatCanopyQuad(buf, -half, half, y, -half, half, 0.9 * tint, 0.94 * tint, 1, mistAlpha);
};

const appendDeclaredClouds = (
  buf: GreedyMeshBuffers,
  size: number,
  seed: number,
  altitude: number,
  coverage: number,
): void => {
  const half = size * 0.5;
  const step = 16;
  const n = Math.max(2, Math.floor(size / step));
  for (let z = 0; z < n; z += 1) {
    for (let x = 0; x < n; x += 1) {
      const hash = Math.abs(Math.sin(x * 12.9898 + z * 78.233 + seed + 71) * 43758.5453) % 1;
      if (hash >= coverage) continue;
      const [x0, z0] = [-half + x * step, -half + z * step];
      emitFlatCanopyQuad(buf, x0, x0 + step, altitude, z0, z0 + step, 1, 0.98, 0.96, 1);
    }
  }
};

/** Emits optional 1-draw-call voxel cloud canopy & valley-mist sheet ONLY when declared. */
export const buildDeclaredCanopyMesh = (product: WorldProduct): GreedyMeshBuffers | null => {
  const { clouds, valleyMist } = product.source.atmosphere;
  if (!clouds && !valleyMist) return null;
  const buf: GreedyMeshBuffers = {
    positions: [],
    normals: [],
    uvs: [],
    colors: [],
    indices: [],
  };
  const half = product.heightfield.size * 0.5;
  if (valleyMist && valleyMist.density > 0) {
    emitValleyMistQuad(buf, half, valleyMist.altitude, valleyMist.density);
  }
  if (clouds) {
    appendDeclaredClouds(
      buf,
      product.heightfield.size,
      product.source.terrain.seed,
      clouds.altitude,
      clouds.coverage,
    );
  }
  return buf.indices.length > 0 ? buf : null;
};

/** Builds optional 1-draw-call `world_canopy.glb` when `clouds` or `valley_mist` is declared. */
export const buildDeclaredCanopyGlb = (product: WorldProduct): Uint8Array | undefined => {
  const canopy = buildDeclaredCanopyMesh(product);
  if (!canopy) return undefined;
  const writer = new GltfBinaryWriter(false);
  const prim = compileGltfPrimitive(
    writer,
    canopy.positions,
    canopy.normals,
    undefined,
    undefined,
    0,
    canopy.indices,
    canopy.colors,
  );
  const bin = writer.toUint8Array();
  const doc: GltfDocument = {
    asset: { version: '2.0', generator: 'ashfox engine core' },
    scene: 0,
    scenes: [{ name: `${product.id}_canopy`, nodes: [0] }],
    nodes: [{ name: `${product.id}_canopy`, mesh: 0 }],
    buffers: [{ byteLength: bin.byteLength }],
    bufferViews: writer.state.bufferViews,
    accessors: writer.state.accessors,
    meshes: [{ name: `${product.id}_canopy`, primitives: [prim] }],
    materials: [
      {
        name: 'world_canopy',
        pbrMetallicRoughness: {
          baseColorFactor: [1, 1, 1, 0.42],
          metallicFactor: 0,
          roughnessFactor: 0.9,
        },
        alphaMode: 'BLEND',
        doubleSided: true,
      },
    ],
  };
  return buildGlb(doc, bin);
};
