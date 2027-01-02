import {
  planeRows,
  brickOrigin,
  brickField,
  cellIndices,
  readCell,
  writeCell,
  type BrickField,
} from '../bricks';
import { skyValue, structureFaceSpans } from './lighting';

import { emissionEmitsPointLight } from '../../../project/program/syntax/emission';
import { cellLightId } from './lighting';
import { type BatchDraft, BatchStore, type MeshCtx, type NonFullScratch, pushQuad } from './batch';
import { computeFaceShade, type MutableFaceShadeInfo } from './lightBake';
import { packGreedyMesh } from './atlasPack';
import { isPaneTile } from './atlasSheet';
import {
  buildTileTable,
  collectPropInstances,
  copySpanColors,
  createShapeLookup,
  emitBoxSpecFaces,
  sliceScratch,
  samePerpNeighbors,
  shiftInstanceOriginY,
  shownFace,
  type SliceDims,
  sliceDimsFor,
  sliceRowStart,
  type SliceScratch,
  type TileTable,
  writeSliceBounds,
  writeSpanColors,
} from './greedyMask';
import { emitCulledGridShape, type EmitCulledQuadFn } from './culledShape';
import { consumeGreedyRectangle } from '../../../math/greedyRectangle';
import type { CompiledModel } from '../../../model/compiled';
import { type CubeFaceDirection } from '../../../model/scene';
import type { TextureAsset } from '../../../model/texture';
import type { AshfoxBlockSettings } from '../../../settings/index';
import type {
  GableCellKey,
  StructureBakedMesh,
  StructureGrid,
  StructureLightingField,
} from '../contract';
import { emitInteriorBakedMeshes } from '../interior/mesh';
import { buildWindowCoverage } from '../interior/glazing';
import {
  cacheBlockState,
  writeQuadUv,
  writeQuadUvRotated,
  type CachedBlockState,
} from './atlasTiles';
import { FACE_BASIS } from './lighting';
import { DIRS6 } from '../spatial';
import {
  describeBlockState,
  isGlazedPane,
  isInteriorVoxelDescriptor,
  type BlockDescriptor,
} from '../tiles';
import { emitVoxelFoliageBatch } from './foliageBatch';
import { emitArchitecturalTrims, resolveStructureTrimProfile } from '../trim/gableTruss';
import type { StructureTrimOptions } from '../trim/profile';
import { surfaceIndex, type SurfaceCatalog } from '../../surface/surfaceLookup';
import { hasMasonryCapSurface, masonryCapTileId } from '../../../textures/surface/materials/shared';

const isFaceCulled = (
  g: GreedyState,
  ownIdx: number,
  ownDesc: BlockDescriptor,
  nx: number,
  ny: number,
  nz: number,
): boolean => {
  const size = g.ctx.grid.size;
  const w = size[0];
  const d = size[2];
  if (nx < 0 || nx >= w || ny < 0 || ny >= g.ctx.maxY || nz < 0 || nz >= d) return false;
  const nIdx = (ny * d + nz) * w + nx;
  const nv = readCell(g.ctx.grid.voxels, nIdx);
  if (nv <= 0 || g.ctx.grid.customTags.has(nIdx)) return false;
  if (g.tiles.isOpaque[nv] === 1) return true;
  return ownDesc.boundary === 'transmitting' && nv === ownIdx;
};

interface FaceSpan {
  readonly u: number;
  readonly v: number;
  readonly mw: number;
  readonly mh: number;
  readonly meta: number;
  readonly owner?: string;
  readonly colors: readonly number[];
}
interface FacePlane {
  readonly spans: FaceSpan[];
  readonly culled: string[];
  raw: number;
}
interface PlaneSource {
  readonly lighting: StructureLightingField;
  readonly planes: FacePlane[][];
}
// A candidate shares clean planes with its committed grid, without retaining that grid.
const gridPlanes = new WeakMap<StructureGrid, PlaneSource>();

// A full face reads the front plane for occlusion, AO and sky and the back
// plane for convex edges. A rectangle can run to either end of its plane.
function* haloIndices(a: BrickField, b: BrickField) {
  const [w, h, d] = a.size;
  for (const key of new Set([...a.pages.keys(), ...b.pages.keys()])) {
    const [x0, y0, z0] = brickOrigin(a, key);
    for (let y = Math.max(0, y0 - 1); y < Math.min(h, y0 + 17); y++)
      for (let z = Math.max(0, z0 - 1); z < Math.min(d, z0 + 17); z++)
        for (let x = Math.max(0, x0 - 1); x < Math.min(w, x0 + 17); x++) yield (y * d + z) * w + x;
  }
}
function affectedPlanes(g: GreedyState, base: StructureGrid, lighting: StructureLightingField) {
  const { grid, lighting: next } = g.ctx;
  const [w, , d] = grid.size;
  const dirty = DIRS6.map(() => new Set<number>());
  for (const i of haloIndices(base.voxels, grid.voxels)) {
    const voxel = readCell(base.voxels, i) !== readCell(grid.voxels, i);
    const before = lighting.sky.openings.get(i),
      after = next.sky.openings.get(i);
    if (
      !voxel &&
      (before === after || before?.every((value, face) => value === after?.[face])) &&
      skyValue(lighting.sky, i) === skyValue(next.sky, i)
    )
      continue;
    const pos = [i % w, Math.floor(i / (w * d)), Math.floor(i / w) % d];
    DIRS6.forEach((dir, k) => {
      const { normal } = FACE_BASIS[dir];
      const axis = normal[0] ? 0 : normal[1] ? 1 : 2;
      const s = pos[axis]!;
      if (voxel) {
        dirty[k]!.add(s);
        dirty[k]!.add(s + normal[axis]!);
      }
      dirty[k]!.add(s - normal[axis]!);
    });
  }
  return dirty;
}

interface GreedyState {
  readonly spans: ReturnType<typeof structureFaceSpans>;
  plane?: FacePlane;
  readonly culled: Map<string, number>;
  readonly ctx: MeshCtx;
  readonly tiles: TileTable;
  readonly windowCoverage: BrickField;
  readonly fullBatches: BatchStore;
  readonly repeatingKeys: Set<string>;
  readonly intFullBatches: BatchStore;
  readonly intRepeatingKeys: Set<string>;
  readonly intBatches: BatchStore;
  readonly scratch: NonFullScratch;
  readonly shadeScratch: MutableFaceShadeInfo;
  readonly capTileFor?: (tileId: string) => string;
}

function* activeRow(starts: readonly number[], limit: number) {
  for (const start of starts) for (let i = start; i < Math.min(limit, start + 16); i++) yield i;
}
const fillSliceRow = (
  starts: readonly number[],
  g: GreedyState,
  dir: CubeFaceDirection,
  dirIdx: number,
  s: number,
  v: number,
  dims: SliceDims,
  slice: SliceScratch,
): number => {
  const n = FACE_BASIS[dir].normal;
  const { grid, descriptors, lighting, maxY } = g.ctx;
  const [w, , d] = grid.size;
  const axis = dims.axis;
  const voxels = grid.voxels;
  const customTags = grid.customTags;
  const isFull = g.tiles.isFull;
  const vStep = axis === 0 ? w : 1;
  const start = sliceRowStart(axis, s, v, w, d);
  const x0 = axis === 0 ? s : 0;
  const y = axis === 1 ? s : v;
  const z0 = axis === 2 ? s : axis === 0 ? 0 : v;
  const uX = axis === 0 ? 0 : 1;
  const uZ = axis === 0 ? 1 : 0;
  const rowBase = v * dims.uLen;
  const bitBase = v * slice.wordsPerRow;
  const rowBits = slice.rowBits;
  let minU = -1;
  let maxU = -1;
  let rowFaces = 0;
  for (const u of activeRow(starts, dims.uLen)) {
    const vIdx = start + u * vStep;
    const voxel = readCell(voxels, vIdx);
    if (voxel <= 0 || isFull[voxel] === 0 || descriptors[voxel]!.foliage || customTags.has(vIdx))
      continue;
    const x = x0 + u * uX;
    const z = z0 + u * uZ;
    const desc = descriptors[voxel]!;
    const emitter = emissionEmitsPointLight(desc.emissive);
    if (isFaceCulled(g, voxel, desc, x + n[0], y + n[1], z + n[2])) {
      if (emitter) {
        const key = cellLightId(x, y, z);
        g.plane?.culled.push(key);
        g.culled.set(key, (g.culled.get(key) ?? 0) + 1);
      }
      continue;
    }
    const shade = computeFaceShade(
      grid,
      descriptors,
      lighting,
      x,
      y,
      z,
      dir,
      desc.layer === 'emissive',
      maxY,
      true,
      g.scratch.colors,
      g.shadeScratch,
    );
    const cellIdx = rowBase + u;
    const tileIdx =
      g.tiles.stateDirTileIdx[voxel * 6 + shownFace(grid, descriptors, voxel, dirIdx, x, y, z)]!;
    // A negative key keeps this emitter's faces local to its voxel. Ordinary keys
    // match AO exactly and limit sky variation to 31/255 across the interpolated span.
    slice.keys[cellIdx] = emitter ? ~vIdx : (shade.aoCode << 3) | (shade.skyByte >>> 5);
    slice.meta[cellIdx] = (tileIdx << 1) | (shade.flip ? 1 : 0);
    writeSpanColors(slice.colors, cellIdx, g.scratch.colors);
    const bw = bitBase + (u >>> 5);
    rowBits[bw] = rowBits[bw]! | (1 << (u & 31));
    if (minU < 0) minU = u;
    maxU = u;
    rowFaces += 1;
  }
  if (maxU >= 0) slice.rowMinU[v] = minU;
  slice.rowMaxU[v] = maxU;
  return rowFaces;
};

const clearRectRowBits = (
  rowBits: Uint32Array,
  wordsPerRow: number,
  vStart: number,
  vEnd: number,
  u0: number,
  u1: number,
): void => {
  const w0 = u0 >>> 5;
  const w1 = (u1 - 1) >>> 5;
  const leftMask = (u0 & 31) === 0 ? 0 : -1 >>> (32 - (u0 & 31));
  const rightMask = (u1 & 31) === 0 ? 0 : -1 << (u1 & 31);
  for (let r = vStart; r < vEnd; r += 1) {
    const rb = r * wordsPerRow;
    if (w0 === w1) {
      rowBits[rb + w0] = rowBits[rb + w0]! & (leftMask | rightMask);
      continue;
    }
    rowBits[rb + w0] = rowBits[rb + w0]! & leftMask;
    for (let k = w0 + 1; k < w1; k += 1) rowBits[rb + k] = 0;
    rowBits[rb + w1] = rowBits[rb + w1]! & rightMask;
  }
};

const batchForSpan = (
  g: GreedyState,
  tileIdx: number,
  mw: number,
  mh: number,
  dir: CubeFaceDirection,
): BatchDraft => {
  const interior = g.tiles.isInterior[tileIdx] === 1;
  const baseTile = g.tiles.tileIds[tileIdx]!;
  const tileId =
    (dir === 'up' || dir === 'down') && g.capTileFor ? g.capTileFor(baseTile) : baseTile;
  let batch = tileId === baseTile ? g.tiles.batches[tileIdx] : undefined;
  if (batch === undefined) {
    batch = (interior ? g.intFullBatches : g.fullBatches).get(g.tiles.layers[tileIdx]!, tileId);
    if (tileId === baseTile) g.tiles.batches[tileIdx] = batch;
  }
  if (mw > 1 || mh > 1) {
    const key =
      tileId === baseTile
        ? g.tiles.repeatKeys[tileIdx]!
        : `${g.tiles.layers[tileIdx]!}:${batch.textureId}`;
    (interior ? g.intRepeatingKeys : g.repeatingKeys).add(key);
  }
  return batch;
};

const writeFullBlockUv = (
  uvs: number[],
  dir: CubeFaceDirection,
  uSign: number,
  rotated: boolean,
  u: number,
  v: number,
  mw: number,
  mh: number,
  originY: number,
): void => {
  if (rotated) {
    writeQuadUvRotated(uvs, 0, 0, mw, mh);
    return;
  }
  const pu = uSign < 0 ? -(u + mw) : u;
  const pv = dir === 'up' ? v : dir === 'down' ? -(v + mh) : -(v + mh + originY);
  writeQuadUv(uvs, pu, pv, mw, mh);
};

const sliceOwner = (key: number, axis: number, s: number, u: number, v: number) =>
  key < 0
    ? cellLightId(axis === 0 ? s : u, axis === 1 ? s : v, axis === 0 ? u : axis === 1 ? v : s)
    : undefined;

function emitSpan(
  g: GreedyState,
  dir: CubeFaceDirection,
  axis: SliceDims['axis'],
  s: number,
  span: FaceSpan,
) {
  const { u, v, mw, mh, meta: m, colors, owner } = span;
  const tileIdx = m >>> 1;
  const basis = FACE_BASIS[dir];
  const hw = g.ctx.grid.size[0] / 2;
  const hd = g.ctx.grid.size[2] / 2;
  const originY = g.ctx.grid.originY ?? 0;
  writeSliceBounds(axis, s, u, v, mw, mh, hw, hd, g.scratch.from, g.scratch.to);
  writeFullBlockUv(
    g.scratch.uvs,
    dir,
    basis.uSign,
    g.tiles.rotated[tileIdx] === 1,
    u,
    v,
    mw,
    mh,
    originY,
  );
  pushQuad(
    batchForSpan(g, tileIdx, mw, mh, dir),
    dir,
    g.scratch.from,
    g.scratch.to,
    g.scratch.uvs,
    colors,
    (m & 1) === 1,
    owner ?? true,
  );
}

const emitMergedSliceQuads = (
  g: GreedyState,
  dir: CubeFaceDirection,
  s: number,
  dims: SliceDims,
  slice: SliceScratch,
): number => {
  const { uLen, vLen, axis } = dims;
  const { keys, meta, rowMinU, rowMaxU, rowBits, wordsPerRow } = slice;
  const basis = FACE_BASIS[dir];
  let merged = 0;
  for (let v = slice.minV; v <= slice.maxV; v += 1) {
    const maxU = rowMaxU[v]!;
    if (maxU < 0) continue;
    const rowBase = v * uLen;
    const bitBase = v * wordsPerRow;
    const wEnd = maxU >>> 5;
    for (let wi = rowMinU[v]! >>> 5; wi <= wEnd; wi += 1) {
      let word = rowBits[bitBase + wi]!;
      rowBits[bitBase + wi] = 0;
      while (word !== 0) {
        const u = (wi << 5) + 31 - Math.clz32(word & -word);
        const cellIdx = rowBase + u;
        const m = meta[cellIdx]!;
        const packed = consumeGreedyRectangle(
          meta,
          uLen,
          cellIdx,
          Math.min(255, uLen - u),
          Math.min(255, vLen - v),
          keys,
        );
        const mw = packed >>> 16;
        const mh = packed & 0xffff;
        const owner = sliceOwner(keys[cellIdx]!, axis, s, u, v);
        g.spans(basis, s, u, v, mw, mh, (x, y, width, height) => {
          copySpanColors(slice.colors, y * uLen + x, basis, width, height, uLen, g.scratch.colors);
          const span = {
            u: x,
            v: y,
            mw: width,
            mh: height,
            meta: m,
            owner,
            colors: g.scratch.colors,
          };
          g.plane?.spans.push({ ...span, colors: span.colors.slice() });
          emitSpan(g, dir, axis, s, span);
          merged += 1;
        });
        const nextU = u + mw;
        if (mh > 1) clearRectRowBits(rowBits, wordsPerRow, v + 1, v + mh, u, nextU);
        const nextWi = nextU >>> 5;
        if (nextWi > wi) {
          const limit = nextWi > wEnd ? wEnd + 1 : nextWi;
          for (let k = wi + 1; k < limit; k += 1) rowBits[bitBase + k] = 0;
          if (nextWi > wEnd) break;
          wi = nextWi;
          word = rowBits[bitBase + wi]!;
          rowBits[bitBase + wi] = 0;
        }
        word &= -1 << (nextU & 31);
      }
    }
  }
  return merged;
};

function meshPlane(
  rows: ReturnType<typeof planeRows>,
  g: GreedyState,
  dirIdx: number,
  s: number,
  dims: SliceDims,
  slice: SliceScratch,
) {
  const dir = DIRS6[dirIdx]!;
  let rawFaces = 0;
  let minV = dims.vLen;
  let maxV = -1;
  for (let v = 0; v < dims.vLen; v += 1) {
    const rowFaces = fillSliceRow(rows(s, v), g, dir, dirIdx, s, v, dims, slice);
    if (rowFaces > 0) {
      rawFaces += rowFaces;
      if (g.plane) g.plane.raw += rowFaces;
      if (maxV < 0) minV = v;
      maxV = v;
    }
  }
  if (maxV < 0) return { rawFaces, mergedQuads: 0 };
  slice.minV = minV;
  slice.maxV = maxV;
  return { rawFaces, mergedQuads: emitMergedSliceQuads(g, dir, s, dims, slice) };
}

function reusePlane(
  g: GreedyState,
  dir: CubeFaceDirection,
  axis: SliceDims['axis'],
  s: number,
  plane: FacePlane,
) {
  for (const key of plane.culled) g.culled.set(key, (g.culled.get(key) ?? 0) + 1);
  for (const span of plane.spans) emitSpan(g, dir, axis, s, span);
}

const greedyMeshFullBlocks = (g: GreedyState, base?: StructureGrid) => {
  const { grid, lighting, maxY } = g.ctx;
  const source = base && gridPlanes.get(base);
  const dirty = source && base && affectedPlanes(g, base, source.lighting);
  const capture =
    maxY === grid.size[1] && grid.rooms.length ? DIRS6.map((): FacePlane[] => []) : undefined;

  const w = g.ctx.grid.size[0];
  const d = g.ctx.grid.size[2];
  let rawFaces = 0;
  let mergedQuads = 0;
  for (let dirIdx = 0; dirIdx < 6; dirIdx += 1) {
    const dir = DIRS6[dirIdx]!;
    const rows = planeRows(grid.voxels, FACE_BASIS[dir].axes);
    const dims = sliceDimsFor(dir, w, g.ctx.maxY, d);
    const slice = sliceScratch(dims.uLen, dims.vLen);
    slice.meta.fill(0, 0, dims.uLen * dims.vLen);
    slice.rowBits.fill(0, 0, dims.vLen * slice.wordsPerRow);
    for (let s = 0; s < dims.sliceLen; s += 1) {
      const cached = source?.planes[dirIdx]?.[s];
      if (cached && !dirty?.[dirIdx]?.has(s)) {
        rawFaces += cached.raw;
        mergedQuads += cached.spans.length;
        capture?.[dirIdx]!.push(cached);
        reusePlane(g, dir, dims.axis, s, cached);
        continue;
      }
      if (capture) {
        g.plane = { raw: 0, spans: [], culled: [] };
        capture[dirIdx]!.push(g.plane);
      }
      const counts = meshPlane(rows, g, dirIdx, s, dims, slice);
      rawFaces += counts.rawFaces;
      mergedQuads += counts.mergedQuads;
    }
  }
  if (capture) gridPlanes.set(grid, { lighting, planes: capture });
  return { rawFaces, mergedQuads };
};

const scanGridShapeRun = (
  ctx: MeshCtx,
  visited: BrickField,
  v: number,
  desc: BlockDescriptor,
  cached: CachedBlockState,
  x: number,
  y: number,
  z: number,
) => {
  const axis: 0 | 2 =
    desc.shape === 'stair' && (cached.facing === 'east' || cached.facing === 'west') ? 2 : 0;
  const straight =
    desc.shape === 'slab' ||
    !cached.parsed.properties.shape ||
    cached.parsed.properties.shape === 'straight';
  if (!straight) return { axis, len: 1 };
  const [w, _h, d] = ctx.grid.size;
  const [limit, stride, stepX, stepZ] = axis === 0 ? [w - x, 1, 1, 0] : [d - z, w, 0, 1];
  const [cx, cz] = [axis === 0 ? 0 : 1, axis === 0 ? 1 : 0];
  const baseIdx = (y * d + z) * w + x;
  let len = 1;
  while (len < Math.min(limit, 255)) {
    const nIdx = baseIdx + len * stride;
    if (
      readCell(visited, nIdx) !== 0 ||
      readCell(ctx.grid.voxels, nIdx) !== v ||
      ctx.grid.customTags.has(nIdx)
    )
      break;
    if (!samePerpNeighbors(ctx, cx, cz, x, y, z, x + len * stepX, z + len * stepZ)) break;
    writeCell(visited, nIdx, 1);
    len += 1;
  }
  return { axis, len };
};

const makeEmitQuad =
  (
    full: BatchStore,
    nonRep: BatchStore,
    repKeys: Set<string>,
    capTileFor?: (tileId: string) => string,
  ): EmitCulledQuadFn =>
  (layer, tile, dir, from, to, uvs, cols, flip, stretch) => {
    const tileId = (dir === 'up' || dir === 'down') && capTileFor ? capTileFor(tile) : tile;
    const b = (stretch ? full : nonRep).get(layer, tileId);
    if (stretch) repKeys.add(`${layer}:${b.textureId}`);
    pushQuad(b, dir, from, to, uvs, cols, flip, true);
  };

const emitNonFullBlocks = (
  g: GreedyState,
  baseProfile: ReturnType<typeof resolveStructureTrimProfile>,
): number => {
  const { ctx, scratch } = g;
  const [w, _h, d] = ctx.grid.size;
  const { boxesAt, facesAt } = createShapeLookup(ctx, baseProfile);
  const total = ctx.maxY * d * w;
  const visited = brickField(ctx.grid.size);
  const emitShellQuad = makeEmitQuad(g.fullBatches, ctx.batches, g.repeatingKeys, g.capTileFor);
  const emitIntQuad = makeEmitQuad(
    g.intFullBatches,
    g.intBatches,
    g.intRepeatingKeys,
    g.capTileFor,
  );
  const { voxels, customTags } = ctx.grid;
  let count = 0;
  for (const idx of cellIndices(voxels, 1)) {
    if (idx >= total) break;
    if (readCell(visited, idx) !== 0) continue;
    const v = readCell(voxels, idx);
    if (v <= 0 || g.tiles.isFull[v] === 1 || customTags.has(idx)) continue;
    const [x, row] = [idx % w, (idx / w) | 0];
    const [z, y] = [row % d, (row / d) | 0];
    const desc = ctx.descriptors[v]!;
    const cached = ctx.parsedStates[v]!;
    const interior = isInteriorVoxelDescriptor(desc);
    if (desc.shape === 'stair' || desc.shape === 'slab') {
      writeCell(visited, idx, 1);
      const run = scanGridShapeRun(ctx, visited, v, desc, cached, x, y, z);
      count += emitCulledGridShape(
        ctx,
        interior ? emitIntQuad : emitShellQuad,
        desc,
        cached,
        x,
        y,
        z,
        scratch,
        { ...run, spans: g.spans },
      );
      continue;
    }
    if (readCell(g.windowCoverage, idx) === 1 && isGlazedPane(desc)) continue;
    const targetBatches = interior ? g.intBatches : ctx.batches;
    for (const spec of facesAt(v, x, y, z)) {
      count += emitBoxSpecFaces(ctx, boxesAt, targetBatches, desc, cached, spec, x, y, z, scratch);
    }
  }
  return count;
};

const masonryCapLookup = (catalog: SurfaceCatalog): ((tileId: string) => string) => {
  const index = surfaceIndex(catalog);
  const memo = new Map<string, string>();
  return (tileId: string) => {
    const hit = memo.get(tileId);
    if (hit !== undefined) return hit;
    const rec = index.get(tileId);
    const out = rec && hasMasonryCapSurface(rec) ? masonryCapTileId(tileId) : tileId;
    memo.set(tileId, out);
    return out;
  };
};

const initGreedyState = (
  grid: StructureGrid,
  lighting: StructureLightingField,
  descriptors: readonly BlockDescriptor[],
  maxY: number,
  capTileFor?: (tileId: string) => string,
): GreedyState => {
  const parsedStates: CachedBlockState[] = grid.states.map(cacheBlockState);
  const ctx: MeshCtx = {
    grid,
    descriptors,
    parsedStates,
    lighting,
    maxY,
    batches: new BatchStore(),
  };
  const colors = [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0];
  return {
    ctx,
    spans: structureFaceSpans(grid),
    culled: new Map(),
    tiles: buildTileTable(ctx),
    windowCoverage: buildWindowCoverage(grid, maxY),
    fullBatches: new BatchStore(),
    repeatingKeys: new Set(),
    intFullBatches: new BatchStore(),
    intRepeatingKeys: new Set(),
    intBatches: new BatchStore(),
    scratch: { from: [0, 0, 0], to: [0, 0, 0], uvs: new Array(8), colors },
    shadeScratch: { aoCode: 0, flip: false, skyByte: 255, colors },
    ...(capTileFor ? { capTileFor } : {}),
  };
};

/** Glass that does not emit carries no baked shade. The interior's boxes follow and bake their own. */
const unshadePanes = (g: GreedyState, isPane: (tileId: string) => boolean): void => {
  for (const store of [g.fullBatches, g.ctx.batches, g.intFullBatches, g.intBatches])
    for (const batch of store.values())
      if (batch.layer !== 'emissive' && isPane(batch.tileId)) batch.colors.subarray().fill(1);
};

type StructureDraftOptions = StructureTrimOptions & {
  readonly baseGrid?: StructureGrid;
  readonly cutawayY?: number;
  readonly descriptors?: readonly BlockDescriptor[];
  readonly tileTextureCache?: Map<string, TextureAsset>;
};

type StructureBakedMeshOptions = StructureDraftOptions & {
  readonly blockSettings: AshfoxBlockSettings;
};

const draftWithCaps = (
  grid: StructureGrid,
  lighting: StructureLightingField,
  customModels: Readonly<Record<string, CompiledModel>>,
  options?: StructureDraftOptions,
  capTileFor?: (tileId: string) => string,
  isPane?: (tileId: string) => boolean,
) => {
  const maxY = Math.min(grid.size[1], options?.cutawayY ?? grid.size[1]);
  const descriptors = options?.descriptors ?? grid.states.map(describeBlockState);
  const g = initGreedyState(grid, lighting, descriptors, maxY, capTileFor);
  const baseProfile = resolveStructureTrimProfile(grid, options);
  const fullCounts = greedyMeshFullBlocks(g, options?.baseGrid);
  const nonFullCount = emitNonFullBlocks(g, baseProfile);
  const articulatedGables = new Set<GableCellKey>();
  const trimCount = emitArchitecturalTrims(
    g.ctx,
    g.scratch,
    baseProfile,
    articulatedGables,
    options?.baseGrid,
  );
  if (isPane) unshadePanes(g, isPane);
  const interiorInstances = shiftInstanceOriginY(
    emitInteriorBakedMeshes(grid, g.intBatches, customModels, maxY, lighting, options?.baseGrid),
    grid.originY ?? 0,
  );

  return {
    g,
    // A luminous cell can contribute power while all six of its faces are internal.
    buriedLights: [...g.culled].flatMap(([key, count]) => (count === 6 ? [key] : [])),
    instances: [...collectPropInstances(grid, customModels, maxY), ...interiorInstances],
    rawFaceCount: fullCounts.rawFaces + nonFullCount,
    mergedQuadCount: fullCounts.mergedQuads + nonFullCount,
    trimCount,
    ...(articulatedGables.size > 0 ? { articulatedGables: [...articulatedGables].sort() } : {}),
  };
};

export const buildStructureBakedMesh = (
  catalog: SurfaceCatalog,
  grid: StructureGrid,
  lighting: StructureLightingField,
  customModels: Readonly<Record<string, CompiledModel>>,
  options: StructureBakedMeshOptions,
): StructureBakedMesh => {
  const { g, ...mesh } = draftWithCaps(
    grid,
    lighting,
    customModels,
    options,
    masonryCapLookup(catalog),
    (tile) => isPaneTile(catalog, tile),
  );
  const { blockSettings } = options;
  const packed = packGreedyMesh(catalog, g, grid, blockSettings, options.tileTextureCache);
  const maxY = Math.min(grid.size[1], options.cutawayY ?? grid.size[1]);
  const descriptors = options.descriptors ?? grid.states.map(describeBlockState);
  const crown = emitVoxelFoliageBatch(catalog, grid, lighting, descriptors, maxY, blockSettings);
  if (!crown) return { ...mesh, ...packed };
  const count = crown.near.indices.length / 6;
  return {
    ...mesh,
    crownLods: [crown.middle, crown.far],
    crownShell: crown.shell,
    rawFaceCount: mesh.rawFaceCount + count,
    mergedQuadCount: mesh.mergedQuadCount + count,
    batches: [...packed.batches, crown.near],
    textures: { ...packed.textures, ...crown.textures },
  };
};
