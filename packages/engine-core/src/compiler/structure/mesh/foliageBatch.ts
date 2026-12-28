import { cellIndices, readCell } from '../bricks';
import { clamp01 } from '@ashfox/internal-contracts';
import {
  computeCanopyVolumeField,
  retainCanopyContact,
  CANOPY_MAX_DEPTH,
} from '../../../../../library/sdk/spec/voxelGi';
import { hash3d } from '../../../math/noise';
import type { TextureAsset } from '../../../model/texture';
import type { AshfoxBlockSettings } from '../../../settings/index';
import type { SurfaceCatalog } from '../../surface/surfaceLookup';
import type { StructureBakedBatch, StructureGrid, StructureLightingField } from '../contract';
import { DIRS6 } from '../spatial';
import type { BlockDescriptor } from '../tiles';
import { buildPackedStructureAtlases, tileLayerKey } from './atlasSheet';
import { BatchStore, pushQuad } from './batch';
import { computeFaceShade, type MutableFaceShadeInfo } from './lightBake';
import { FACE_BASIS } from './lighting';

const isFoliageFaceNeighbor = (
  grid: StructureGrid,
  descriptors: readonly BlockDescriptor[],
  maxY: number,
  nx: number,
  ny: number,
  nz: number,
): 'air' | 'solid' | 'leaf' => {
  const [w, , d] = grid.size;
  if (nx < 0 || nx >= w || ny < 0 || ny >= maxY || nz < 0 || nz >= d) return 'air';
  const nIdx = (ny * d + nz) * w + nx;
  const nv = readCell(grid.voxels, nIdx);
  if (nv <= 0 || grid.customTags.has(nIdx)) return 'air';
  const nDesc = descriptors[nv]!;
  if (nDesc.solidOpaque) return 'solid';
  return nDesc.foliage && nDesc.shape === 'full' ? 'leaf' : 'air';
};

const writeLeafSwayUv1 = (
  out: number[],
  fromY: number,
  toY: number,
  dir: (typeof DIRS6)[number],
  groundY: number,
  seed: number,
): void => {
  const phase = (seed & 0xfff) / 4096;
  const pack = (y: number): readonly [number, number] => {
    const h = Math.max(0.25, y - groundY);
    const sway = clamp01(h / 10) * 0.65;
    return [Math.round(h * 64) + phase, sway];
  };
  const low = pack(fromY);
  const high = pack(toY);
  if (dir === 'up') {
    out.push(high[0], high[1], high[0], high[1], high[0], high[1], high[0], high[1]);
  } else if (dir === 'down') {
    out.push(low[0], low[1], low[0], low[1], low[0], low[1], low[0], low[1]);
  } else {
    const corners = FACE_BASIS[dir].corners;
    for (let i = 0; i < 4; i += 1) {
      const p = corners[i * 3 + 1] === 1 ? high : low;
      out.push(p[0], p[1]);
    }
  }
};

const LEAF_TILE_UV_INSET = 0.005;
const LEAF_TILE_UV_SPAN = 1 - LEAF_TILE_UV_INSET * 2;
// Choose a starting corner and traversal direction. Geometry, winding and sway stay put.
const leafOrientations = Array.from({ length: 8 }, (_, transform) => {
  const corners = [
    [0, 0],
    [1, 0],
    [1, 1],
    [0, 1],
  ];
  return corners.flatMap((_, i) => corners[(transform + (transform < 4 ? i : -i)) & 3]!);
});

const leafUvs = (seed: number, x: number, y: number, z: number, dir: (typeof DIRS6)[number]) => {
  // Keep handedness constant across a plane so adjacent crowns cannot form mirror pairs.
  const [nx, ny, nz] = FACE_BASIS[dir].normal;
  const plane = x * nx + y * ny + z * nz;
  const faceSeed = seed ^ DIRS6.indexOf(dir);
  const mirror = hash3d(plane, 0, 0, faceSeed) < 0.5 ? 0 : 4;
  const offset = Math.floor(hash3d(x, y, z, faceSeed) * 4);
  return leafOrientations[mirror + ((x + y + z + offset) & 3)]!;
};

const COARSE_LEAF_THRESHOLD = 2;

export interface CoarseLeafCells {
  readonly cw: number;
  readonly ch: number;
  readonly cd: number;
  readonly factor: number;
  /** Representative fine voxel index per coarse cell, or `-1` when below threshold. */
  readonly repIdx: ReadonlyMap<number, number>;
}

function* foliageIndices(
  grid: StructureGrid,
  descriptors: readonly BlockDescriptor[],
  maxY: number,
) {
  const [w, , d] = grid.size;
  for (const idx of cellIndices(grid.voxels, 1)) {
    if (idx >= maxY * w * d) break;
    if (!grid.customTags.has(idx) && descriptors[readCell(grid.voxels, idx)]!.foliage) yield idx;
  }
}

/**
 * Downsamples fine foliage cells into `factor`-metre coarse cells using the canonical
 * world LOD threshold (`>= 2` occupied fine cells for `factor = 2`).
 * Shared by structure LOD1 cutout foliage and LOD2 horizon proxy foliage.
 */
export const buildCoarseLeafCells = (
  grid: StructureGrid,
  descriptors: readonly BlockDescriptor[],
  maxY: number,
  factor: number,
): CoarseLeafCells => {
  const [w, , d] = grid.size;
  const cw = Math.ceil(w / factor);
  const ch = Math.ceil(maxY / factor);
  const cd = Math.ceil(d / factor);
  const hits = new Map<number, { count: number; first: number }>();
  for (const i of foliageIndices(grid, descriptors, maxY)) {
    const cx = Math.floor((i % w) / factor),
      cz = Math.floor((Math.floor(i / w) % d) / factor),
      cy = Math.floor(i / (w * d * factor));
    const k = (cy * cd + cz) * cw + cx;
    const old = hits.get(k);
    if (old) old.count++;
    else hits.set(k, { count: 1, first: i });
  }
  const repIdx = new Map<number, number>();
  for (const i of [...hits.keys()].sort((a, b) => a - b)) {
    const { count, first } = hits.get(i)!;
    if (count >= COARSE_LEAF_THRESHOLD) repIdx.set(i, first);
  }
  return { cw, ch, cd, factor, repIdx };
};

interface FoliageEmitCtx {
  readonly grid: StructureGrid;
  readonly lighting: StructureLightingField;
  readonly descriptors: readonly BlockDescriptor[];
  readonly maxY: number;
  readonly hw: number;
  readonly hd: number;
  readonly originY: number;
  readonly canopy: ReturnType<typeof buildFoliageCanopy>;
  readonly store: BatchStore;
  readonly colors: number[];
  readonly shadeScratch: MutableFaceShadeInfo;
  readonly from: [number, number, number];
  readonly to: [number, number, number];
  readonly uv1ByKey: Map<string, number[]>;
  readonly requests: { readonly layer: 'cutout'; readonly tileId: string }[];
  readonly seenTiles: Set<string>;
}

const resolveFoliageContact = (
  ctx: FoliageEmitCtx,
  cIdx: number,
  nx: number,
  ny: number,
  nz: number,
  n: readonly [number, number, number],
  interiorAo: number,
): number | null => {
  if (n[0] + n[1] + n[2] < 0) return null;
  const other = ctx.canopy(nx, ny, nz);
  if (!retainCanopyContact(cIdx, other.depth)) return null;
  return 0.5 * (interiorAo + other.ao);
};

const emitFoliageCellFaces = (
  ctx: FoliageEmitCtx,
  x: number,
  y: number,
  z: number,
  desc: BlockDescriptor,
): number => {
  ctx.from[0] = x - ctx.hw;
  ctx.from[1] = y;
  ctx.from[2] = z - ctx.hd;
  ctx.to[0] = x + 1 - ctx.hw;
  ctx.to[1] = y + 1;
  ctx.to[2] = z + 1 - ctx.hd;
  const { depth: cIdx, ao: interiorAo } = ctx.canopy(x, y, z);
  let emitted = 0;
  for (const dir of DIRS6) {
    const n = FACE_BASIS[dir].normal;
    const [nx, ny, nz] = [x + n[0], y + n[1], z + n[2]];
    const kind = isFoliageFaceNeighbor(ctx.grid, ctx.descriptors, ctx.maxY, nx, ny, nz);
    if (kind === 'solid') continue;
    // At LOD0 retain shell contact layers 1 and 2 with deterministic positive-axis ownership.
    const faceInteriorAo =
      kind === 'leaf' ? resolveFoliageContact(ctx, cIdx, nx, ny, nz, n, interiorAo) : interiorAo;
    if (faceInteriorAo === null) continue;
    const tileId = dir === 'up' ? desc.top : dir === 'down' ? desc.bottom : desc.side;
    const shade = computeFaceShade(
      ctx.grid,
      ctx.descriptors,
      ctx.lighting,
      x,
      y,
      z,
      dir,
      false,
      ctx.maxY,
      true,
      ctx.colors,
      ctx.shadeScratch,
    );
    for (let i = 0; i < 12; i += 1) ctx.colors[i] = ctx.colors[i]! * faceInteriorAo;
    const draft = ctx.store.get('cutout', tileId);
    if (!ctx.seenTiles.has(tileId)) {
      ctx.seenTiles.add(tileId);
      ctx.requests.push({ layer: 'cutout', tileId });
    }
    pushQuad(
      draft,
      dir,
      ctx.from,
      ctx.to,
      leafUvs(ctx.grid.seed, x, y, z, dir),
      ctx.colors,
      shade.flip,
    );
    const key = tileLayerKey('cutout', tileId);
    let uv1 = ctx.uv1ByKey.get(key);
    if (!uv1) {
      uv1 = [];
      ctx.uv1ByKey.set(key, uv1);
    }
    writeLeafSwayUv1(uv1, y + ctx.originY, y + 1 + ctx.originY, dir, 0, ctx.grid.seed);
    emitted += 1;
  }
  return emitted;
};

const packFoliageDrafts = (
  catalog: SurfaceCatalog,
  ctx: FoliageEmitCtx,
  blockSettings: AshfoxBlockSettings,
  atlasPrefix: string,
): {
  readonly batch: StructureBakedBatch;
  readonly textures: Readonly<Record<string, TextureAsset>>;
} => {
  const atlas = buildPackedStructureAtlases(ctx.requests, catalog, blockSettings, atlasPrefix);
  const positions: number[] = [];
  const normals: number[] = [];
  const outUvs: number[] = [];
  const outUv1: number[] = [];
  const outColors: number[] = [];
  const indices: number[] = [];
  let textureId = '';
  for (const draft of ctx.store.batches.values()) {
    if (draft.indices.length === 0) continue;
    const key = tileLayerKey('cutout', draft.tileId);
    const rect = atlas.rects.get(key)!;
    textureId = rect.textureId;
    const baseVert = positions.length / 3;
    const posArr = draft.positions.subarray();
    const normArr = draft.normals.subarray();
    const uvArr = draft.uvs.subarray();
    const colArr = draft.colors.subarray();
    const idxArr = draft.indices.subarray();
    const vertCount = posArr.length / 3;
    for (let i = 0; i < vertCount; i += 1) {
      positions.push(posArr[i * 3]!, posArr[i * 3 + 1]! + ctx.originY, posArr[i * 3 + 2]!);
      normals.push(normArr[i * 3]!, normArr[i * 3 + 1]!, normArr[i * 3 + 2]!);
      const u = LEAF_TILE_UV_INSET + uvArr[i * 2]! * LEAF_TILE_UV_SPAN;
      const v = LEAF_TILE_UV_INSET + uvArr[i * 2 + 1]! * LEAF_TILE_UV_SPAN;
      outUvs.push(rect.u0 + u * rect.uSpan, rect.v0 + v * rect.vSpan);
      outColors.push(colArr[i * 3]!, colArr[i * 3 + 1]!, colArr[i * 3 + 2]!);
    }
    const uv1 = ctx.uv1ByKey.get(key)!;
    for (let i = 0; i < uv1.length; i += 1) outUv1.push(uv1[i]!);
    for (let i = 0; i < idxArr.length; i += 1) indices.push(idxArr[i]! + baseVert);
  }
  return {
    batch: {
      layer: 'cutout',
      isFoliage: true,
      textureId,
      pomBounds: [],
      positions,
      normals,
      uvs: outUvs,
      uv1: outUv1,
      colors: outColors,
      indices,
    },
    textures: atlas.textures,
  };
};

const emitCoarseFoliageCellFaces = (
  ctx: FoliageEmitCtx,
  coarse: CoarseLeafCells,
  cx: number,
  cy: number,
  cz: number,
  repIdx: number,
): number => {
  const [w, , d] = ctx.grid.size;
  const f = coarse.factor;
  const y0 = cy * f;
  const y1 = Math.min(ctx.maxY, y0 + f);
  ctx.from[0] = cx * f - ctx.hw;
  ctx.from[1] = y0;
  ctx.from[2] = cz * f - ctx.hd;
  ctx.to[0] = Math.min(w, (cx + 1) * f) - ctx.hw;
  ctx.to[1] = y1;
  ctx.to[2] = Math.min(d, (cz + 1) * f) - ctx.hd;
  const ry = Math.floor(repIdx / (w * d));
  const rem = repIdx - ry * w * d;
  const rz = Math.floor(rem / w);
  const rx = rem - rz * w;
  const desc = ctx.descriptors[readCell(ctx.grid.voxels, repIdx)]!;
  const { ao: interiorAo } = ctx.canopy(cx, cy, cz);
  let emitted = 0;
  for (const dir of DIRS6) {
    const n = FACE_BASIS[dir].normal;
    const ncx = cx + n[0];
    const ncy = cy + n[1];
    const ncz = cz + n[2];
    if (
      ncx >= 0 &&
      ncx < coarse.cw &&
      ncy >= 0 &&
      ncy < coarse.ch &&
      ncz >= 0 &&
      ncz < coarse.cd &&
      coarse.repIdx.has((ncy * coarse.cd + ncz) * coarse.cw + ncx)
    ) {
      continue;
    }
    const tileId = dir === 'up' ? desc.top : dir === 'down' ? desc.bottom : desc.side;
    const shade = computeFaceShade(
      ctx.grid,
      ctx.descriptors,
      ctx.lighting,
      rx,
      ry,
      rz,
      dir,
      false,
      ctx.maxY,
      true,
      ctx.colors,
      ctx.shadeScratch,
    );
    for (let i = 0; i < 12; i += 1) ctx.colors[i] = ctx.colors[i]! * interiorAo;
    const draft = ctx.store.get('cutout', tileId);
    if (!ctx.seenTiles.has(tileId)) {
      ctx.seenTiles.add(tileId);
      ctx.requests.push({ layer: 'cutout', tileId });
    }
    pushQuad(
      draft,
      dir,
      ctx.from,
      ctx.to,
      leafUvs(ctx.grid.seed, rx, ry, rz, dir),
      ctx.colors,
      shade.flip,
    );
    const key = tileLayerKey('cutout', tileId);
    let uv1 = ctx.uv1ByKey.get(key);
    if (!uv1) {
      uv1 = [];
      ctx.uv1ByKey.set(key, uv1);
    }
    writeLeafSwayUv1(uv1, y0 + ctx.originY, y1 + ctx.originY, dir, 0, ctx.grid.seed);
    emitted += 1;
  }
  return emitted;
};

const buildFoliageCanopy = (
  grid: StructureGrid,
  descriptors: readonly BlockDescriptor[],
  maxY: number,
  coarse: CoarseLeafCells | null,
) => {
  const [w, h, d] = coarse
    ? ([coarse.cw, coarse.ch, coarse.cd] as const)
    : ([grid.size[0], maxY, grid.size[2]] as const);
  const bins = new Map<string, number[]>();
  const leaves = coarse ? coarse.repIdx.keys() : foliageIndices(grid, descriptors, maxY);
  for (const i of leaves) {
    const k = [(i % w) >> 4, Math.floor(i / (w * d)) >> 4, (Math.floor(i / w) % d) >> 4].join();
    let list = bins.get(k);
    if (!list) bins.set(k, (list = []));
    list.push(i);
  }
  const result = new Map<number, { depth: number; ao: number }>();
  for (const list of bins.values()) {
    const first = list[0]!,
      r = CANOPY_MAX_DEPTH + 1;
    const ox = (first % w) & ~15,
      oy = Math.floor(first / (w * d)) & ~15,
      oz = (Math.floor(first / w) % d) & ~15;
    const x0 = Math.max(0, ox - r),
      y0 = Math.max(0, oy - r),
      z0 = Math.max(0, oz - r);
    const idx = (x: number, y: number, z: number) => ((y + y0) * d + z + z0) * w + x + x0;
    const desc = (i: number) =>
      grid.customTags.has(i) ? undefined : descriptors[readCell(grid.voxels, i)];
    const window = computeCanopyVolumeField(
      Math.min(w, ox + 16 + r) - x0,
      Math.min(h, oy + 16 + r) - y0,
      Math.min(d, oz + 16 + r) - z0,
      (x, y, z) => (coarse ? coarse.repIdx.has(idx(x, y, z)) : !!desc(idx(x, y, z))?.foliage),
      (x, y, z) => !coarse && !!desc(idx(x, y, z))?.solidOpaque,
    );
    for (const i of list) {
      const x = (i % w) - x0,
        z = (Math.floor(i / w) % d) - z0,
        y = Math.floor(i / (w * d)) - y0;
      const j = (z * window.strideX + x) * window.height + y;
      result.set(i, { depth: window.depth[j]!, ao: window.interiorAo[j]! });
    }
  }
  return (x: number, y: number, z: number) => result.get((y * d + z) * w + x)!;
};

const emitAllCoarseFoliageFaces = (ctx: FoliageEmitCtx, coarse: CoarseLeafCells) => {
  let count = 0;
  for (const [i, rep] of coarse.repIdx)
    count += emitCoarseFoliageCellFaces(
      ctx,
      coarse,
      i % coarse.cw,
      Math.floor(i / (coarse.cw * coarse.cd)),
      Math.floor(i / coarse.cw) % coarse.cd,
      rep,
    );
  return count;
};
const emitAllFineFoliageFaces = (ctx: FoliageEmitCtx) => {
  const [w, , d] = ctx.grid.size;
  let count = 0;
  for (const i of foliageIndices(ctx.grid, ctx.descriptors, ctx.maxY))
    count += emitFoliageCellFaces(
      ctx,
      i % w,
      Math.floor(i / (w * d)),
      Math.floor(i / w) % d,
      ctx.descriptors[readCell(ctx.grid.voxels, i)]!,
    );
  return count;
};

/**
 * Emits voxel leaf-block faces (`form=foliage`) with opaque-neighbor culling, per-vertex voxel
 * AO and skylight, crisp 1:1 tile atlas UVs, and height-anchored wind sway. Shared canonically
 * by LOD0 (`greedyMesh.ts`, `coarseFactor = 1`, one-sided internal leaf contacts for porous
 * see-through) and LOD1 (`lod.ts`, `coarseFactor = 2`, coarse cells with internal leaf faces
 * culled to match coarse world leaf culling).
 */
export const emitVoxelFoliageBatch = (
  catalog: SurfaceCatalog,
  grid: StructureGrid,
  lighting: StructureLightingField,
  descriptors: readonly BlockDescriptor[],
  maxY: number,
  blockSettings: AshfoxBlockSettings,
  atlasPrefix: string,
  coarseFactor = 1,
): {
  readonly batch: StructureBakedBatch | null;
  readonly textures: Readonly<Record<string, TextureAsset>>;
  readonly faceCount: number;
} => {
  const [w, , d] = grid.size;
  const coarse =
    coarseFactor > 1 ? buildCoarseLeafCells(grid, descriptors, maxY, coarseFactor) : null;
  const canopy = buildFoliageCanopy(grid, descriptors, maxY, coarse);
  const colors = new Array<number>(12);
  const ctx: FoliageEmitCtx = {
    grid,
    lighting,
    descriptors,
    maxY,
    hw: w * 0.5,
    hd: d * 0.5,
    originY: grid.originY ?? 0,
    canopy,
    store: new BatchStore(),
    colors,
    shadeScratch: { aoCode: 0, flip: false, skyByte: 255, colors },
    from: [0, 0, 0],
    to: [0, 0, 0],
    uv1ByKey: new Map<string, number[]>(),
    requests: [],
    seenTiles: new Set<string>(),
  };
  const faceCount = coarse ? emitAllCoarseFoliageFaces(ctx, coarse) : emitAllFineFoliageFaces(ctx);
  if (faceCount === 0) return { batch: null, textures: {}, faceCount: 0 };
  return { ...packFoliageDrafts(catalog, ctx, blockSettings, atlasPrefix), faceCount };
};
