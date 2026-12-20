import { clamp01 } from '@ashfox/internal-contracts';
import {
  CANOPY_FRINGE_SPEC,
  blendVolumeNormal,
  computeCanopyVolumeField,
  shouldEmitFaceFringe,
  type CanopyVolumeField,
} from '../../../../../library/sdk/spec/voxelGi';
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

const isFoliageFaceCulled = (
  grid: StructureGrid,
  descriptors: readonly BlockDescriptor[],
  maxY: number,
  nx: number,
  ny: number,
  nz: number,
): boolean => {
  const [w, , d] = grid.size;
  if (nx < 0 || nx >= w || ny < 0 || ny >= maxY || nz < 0 || nz >= d) return false;
  const nIdx = (ny * d + nz) * w + nx;
  const nv = grid.voxels[nIdx]!;
  if (nv <= 0 || grid.customTags[nIdx] !== null) return false;
  const nDesc = descriptors[nv]!;
  return nDesc.solidOpaque || (nDesc.foliage && nDesc.shape === 'full');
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

const LEAF_TILE_UV_INSET = 0.18;
const LEAF_TILE_UV_SPAN = 1 - LEAF_TILE_UV_INSET * 2;
const UNIT_QUAD_UVS = [0, 0, 1, 0, 1, 1, 0, 1] as const;

interface FoliageEmitCtx {
  readonly grid: StructureGrid;
  readonly lighting: StructureLightingField;
  readonly descriptors: readonly BlockDescriptor[];
  readonly maxY: number;
  readonly hw: number;
  readonly hd: number;
  readonly originY: number;
  readonly canopy: CanopyVolumeField;
  readonly fringeEnabled: boolean;
  readonly store: BatchStore;
  readonly colors: number[];
  readonly shadeScratch: MutableFaceShadeInfo;
  readonly from: [number, number, number];
  readonly to: [number, number, number];
  readonly uv1ByKey: Map<string, number[]>;
  readonly requests: { readonly layer: 'cutout'; readonly tileId: string }[];
  readonly seenTiles: Set<string>;
}

const patchLastQuadNormal = (
  draft: ReturnType<BatchStore['get']>,
  n: readonly [number, number, number],
): void => {
  const arr = draft.normals.subarray();
  const base = arr.length - 12;
  if (base < 0) return;
  for (let i = 0; i < 4; i += 1) {
    arr[base + i * 3] = n[0];
    arr[base + i * 3 + 1] = n[1];
    arr[base + i * 3 + 2] = n[2];
  }
};

const emitFoliageFringe = (
  ctx: FoliageEmitCtx,
  draft: ReturnType<BatchStore['get']>,
  x: number,
  y: number,
  z: number,
  dir: (typeof DIRS6)[number],
  n: readonly [number, number, number],
  blendedN: readonly [number, number, number],
  uv1: number[],
): void => {
  if (n[1] < 0) return;
  const hash =
    Math.abs(
      Math.imul(x + 37, 73856093) ^ Math.imul(y + 11, 19349663) ^ Math.imul(z + 53, 83492791),
    ) & 3;
  if (hash !== 0) return;
  const inset = CANOPY_FRINGE_SPEC.inset;
  const reach = CANOPY_FRINGE_SPEC.reach;
  const droop = CANOPY_FRINGE_SPEC.droop;
  const corners = FACE_BASIS[dir].corners;
  const sx = ctx.to[0] - ctx.from[0];
  const sy = ctx.to[1] - ctx.from[1];
  const sz = ctx.to[2] - ctx.from[2];
  const c0x = ctx.from[0] + corners[6]! * sx;
  const c0y = ctx.from[1] + corners[7]! * sy;
  const c0z = ctx.from[2] + corners[8]! * sz;
  const c1x = ctx.from[0] + corners[9]! * sx;
  const c1y = ctx.from[1] + corners[10]! * sy;
  const c1z = ctx.from[2] + corners[11]! * sz;
  const p0x = c0x + (c1x - c0x) * inset;
  const p0y = c0y + (c1y - c0y) * inset;
  const p0z = c0z + (c1z - c0z) * inset;
  const p1x = c1x + (c0x - c1x) * inset;
  const p1y = c1y + (c0y - c1y) * inset;
  const p1z = c1z + (c0z - c1z) * inset;
  const ox = n[0] * reach;
  const oy = n[1] * reach - droop;
  const oz = n[2] * reach;
  const baseVert = draft.positions.length / 3;
  draft.positions.push3(p0x, p0y, p0z);
  draft.positions.push3(p1x, p1y, p1z);
  draft.positions.push3(p1x + ox, p1y + oy, p1z + oz);
  draft.positions.push3(p0x + ox, p0y + oy, p0z + oz);
  for (let i = 0; i < 4; i += 1) {
    draft.normals.push3(blendedN[0], blendedN[1], blendedN[2]);
    draft.colors.push3(ctx.colors[0]!, ctx.colors[1]!, ctx.colors[2]!);
  }
  draft.uvs.push2(0, 0);
  draft.uvs.push2(1, 0);
  draft.uvs.push2(1, 1);
  draft.uvs.push2(0, 1);
  draft.indices.pushQuadIndices(baseVert, false);
  const h = Math.max(0.25, y + 1 + ctx.originY);
  const sway = clamp01(h / 10) * 0.65;
  const phase = (ctx.grid.seed & 0xfff) / 4096;
  const hx = Math.round(h * 64) + phase;
  uv1.push(hx, sway, hx, sway, hx, sway, hx, sway);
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
  const cIdx = (z * ctx.canopy.strideX + x) * ctx.canopy.height + y;
  const interiorAo = ctx.canopy.interiorAo[cIdx]!;
  const volN: readonly [number, number, number] = [
    ctx.canopy.normals[cIdx * 3]!,
    ctx.canopy.normals[cIdx * 3 + 1]!,
    ctx.canopy.normals[cIdx * 3 + 2]!,
  ];
  const [w, , d] = ctx.grid.size;
  let emitted = 0;
  for (const dir of DIRS6) {
    const n = FACE_BASIS[dir].normal;
    const nx = x + n[0];
    const ny = y + n[1];
    const nz = z + n[2];
    if (isFoliageFaceCulled(ctx.grid, ctx.descriptors, ctx.maxY, nx, ny, nz)) {
      continue;
    }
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
    for (let i = 0; i < 12; i += 1) ctx.colors[i] = ctx.colors[i]! * interiorAo;
    const draft = ctx.store.get('cutout', tileId);
    if (!ctx.seenTiles.has(tileId)) {
      ctx.seenTiles.add(tileId);
      ctx.requests.push({ layer: 'cutout', tileId });
    }
    pushQuad(draft, dir, ctx.from, ctx.to, UNIT_QUAD_UVS, ctx.colors, shade.flip);
    const blendedN = blendVolumeNormal(n, volN);
    patchLastQuadNormal(draft, blendedN);
    const key = tileLayerKey('cutout', tileId);
    let uv1 = ctx.uv1ByKey.get(key);
    if (!uv1) {
      uv1 = [];
      ctx.uv1ByKey.set(key, uv1);
    }
    writeLeafSwayUv1(uv1, y + ctx.originY, y + 1 + ctx.originY, dir, 0, ctx.grid.seed);
    const atBorder = nx < 0 || nx >= w || nz < 0 || nz >= d;
    if (shouldEmitFaceFringe(true, atBorder, ctx.fringeEnabled)) {
      emitFoliageFringe(ctx, draft, x, y, z, dir, n, blendedN, uv1);
    }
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

/**
 * Emits all exposed voxel leaf-block faces (`form=foliage`) with internal-face culling,
 * per-vertex voxel AO and skylight, crisp 1:1 tile atlas UVs, and height-anchored wind sway.
 * Shared canonically by LOD0 (`greedyMesh.ts`) and LOD1/LOD2 (`lod.ts`).
 */
export const emitVoxelFoliageBatch = (
  catalog: SurfaceCatalog,
  grid: StructureGrid,
  lighting: StructureLightingField,
  descriptors: readonly BlockDescriptor[],
  maxY: number,
  blockSettings: AshfoxBlockSettings,
  atlasPrefix: string,
  fringeEnabled = true,
): {
  readonly batch: StructureBakedBatch | null;
  readonly textures: Readonly<Record<string, TextureAsset>>;
  readonly faceCount: number;
} => {
  const [w, , d] = grid.size;
  const canopy = computeCanopyVolumeField(
    w,
    maxY,
    d,
    (x, y, z) => {
      const idx = (y * d + z) * w + x;
      const v = grid.voxels[idx]!;
      return v > 0 && grid.customTags[idx] === null && descriptors[v]!.foliage;
    },
    (x, y, z) => {
      const idx = (y * d + z) * w + x;
      const v = grid.voxels[idx]!;
      return v > 0 && grid.customTags[idx] === null && descriptors[v]!.solidOpaque;
    },
  );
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
    fringeEnabled,
    store: new BatchStore(),
    colors,
    shadeScratch: { aoCode: 0, flip: false, skyByte: 255, colors },
    from: [0, 0, 0],
    to: [0, 0, 0],
    uv1ByKey: new Map<string, number[]>(),
    requests: [],
    seenTiles: new Set<string>(),
  };
  let faceCount = 0;
  for (let y = 0; y < maxY; y += 1) {
    for (let z = 0; z < d; z += 1) {
      const row = (y * d + z) * w;
      for (let x = 0; x < w; x += 1) {
        const idx = row + x;
        const v = grid.voxels[idx]!;
        if (v <= 0 || grid.customTags[idx] !== null || !descriptors[v]!.foliage) continue;
        faceCount += emitFoliageCellFaces(ctx, x, y, z, descriptors[v]!);
      }
    }
  }
  if (faceCount === 0) return { batch: null, textures: {}, faceCount: 0 };
  return { ...packFoliageDrafts(catalog, ctx, blockSettings, atlasPrefix), faceCount };
};
