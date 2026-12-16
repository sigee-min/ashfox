import type { SurfaceCatalog } from '../../surface/surfaceLookup';
import { clamp01 } from '@ashfox/internal-contracts';
import { CUBE_FACE_FRAMES, type CubeFaceDirection } from '../../../model/scene';
import { BatchStore, createBatchDraft, pushQuad, type BatchDraft } from './batch';
import type { BlockDescriptor, BlockRenderLayer } from '../tiles/blocks';
import type { StructureGrid, StructureLightingField } from '../contract';
import { computeFaceShade } from './lighting';
import type { CachedBlockState } from './faceTexture';
import { tileMeanSrgb } from '../tiles/tileSemantics';
import { DIRS6 } from '../gridQuery';

import { srgbChannelToLinear } from '../../../textures/colorSpace';
import { isInsideEnclosedRoom } from '../weather/vertexWeather';

export type P3 = readonly [number, number, number];

export interface LodCtx {
  catalog: SurfaceCatalog;
  grid: StructureGrid;
  descs: readonly BlockDescriptor[];
  states: readonly CachedBlockState[];
  light: StructureLightingField;
  ext: Uint8Array;
  full: BatchStore;
  rep: Set<string>;
  nonRep: BatchStore;
  albedo: Map<string, P3>;
  horizon: boolean;
  from: [number, number, number];
  to: [number, number, number];
  uvs: number[];
  cols: number[];
}

export interface LodCell {
  key: string;
  layer: BlockRenderLayer;
  tile: string;
  flip: boolean;
  /** Quarter-turned tile (horizontal pillar side). */
  rotated: boolean;
  cols: readonly number[];
}

export const shOf = (
  c: LodCtx,
  p: P3,
  d: CubeFaceDirection,
  em: boolean,
  ao: boolean,
): ReturnType<typeof computeFaceShade> =>
  computeFaceShade(c.grid, c.descs, c.light, p[0], p[1], p[2], d, em, c.grid.size[1], ao);

export const faceAxes = (d: CubeFaceDirection): readonly [0 | 1 | 2, 0 | 1 | 2, 0 | 1 | 2] =>
  CUBE_FACE_FRAMES[d].axes;

const tileAlbedo = (ctx: LodCtx, tile: string): P3 => {
  const hit = ctx.albedo.get(tile);
  if (hit) return hit;
  const srgb = tileMeanSrgb(tile, ctx.catalog);
  const res: P3 = srgb
    ? [srgbChannelToLinear(srgb[0]), srgbChannelToLinear(srgb[1]), srgbChannelToLinear(srgb[2])]
    : [0.5, 0.5, 0.5];
  ctx.albedo.set(tile, res);
  return res;
};

const floodIdx = (g: StructureGrid, l: StructureLightingField, m: Uint8Array, p: P3) => {
  const [x, y, z] = p;
  const [w, h, d] = g.size;
  if (x < 0 || x >= w || y < 0 || y >= h || z < 0 || z >= d) return -1;
  const idx = (y * d + z) * w + x;
  if (m[idx] !== 0 || g.voxels[idx]! > 0 || l.sky[idx]! < 64) return -1;
  return isInsideEnclosedRoom(g, x, y, z) ? -1 : idx;
};

/** Flood-fills sky-connected exterior air cells to cull occluded interior rooms in LOD1/LOD2. */
export const buildExtMask = (g: StructureGrid, l: StructureLightingField): Uint8Array => {
  const [w, h, d] = g.size;
  const vol = w * h * d;
  const mask = new Uint8Array(vol);
  const q = new Int32Array(vol);
  let [head, tail] = [0, 0];
  for (let i = 0; i < vol; i += 1) {
    if (g.voxels[i]! > 0) continue;
    const [x, z, y] = [i % w, Math.floor(i / w) % d, Math.floor(i / (w * d))];
    const edge = x === 0 || x === w - 1 || z === 0 || z === d - 1 || y === h - 1;
    if (edge && !isInsideEnclosedRoom(g, x, y, z)) [mask[i], q[tail++]] = [1, i];
  }
  while (head < tail) {
    const cur = q[head++]!;
    const [cx, cz, cy] = [cur % w, Math.floor(cur / w) % d, Math.floor(cur / (w * d))];
    for (const dir of DIRS6) {
      const n = CUBE_FACE_FRAMES[dir].normal;
      const nIdx = floodIdx(g, l, mask, [cx + n[0], cy + n[1], cz + n[2]]);
      if (nIdx >= 0) [mask[nIdx], q[tail++]] = [1, nIdx];
    }
  }
  return mask;
};

const shadesLeaves = (d: BlockDescriptor) => d.foliage || d.clinging;
export const isExt = (
  ctx: LodCtx,
  own: number,
  desc: BlockDescriptor,
  nx: number,
  ny: number,
  nz: number,
) => {
  const [w, h, d] = ctx.grid.size;
  if (ny < 0) return false;
  if (nx < 0 || nx >= w || ny >= h || nz < 0 || nz >= d) return true;
  const nIdx = (ny * d + nz) * w + nx;
  if (ctx.ext[nIdx] === 1) return true;
  if (isInsideEnclosedRoom(ctx.grid, nx, ny, nz)) return false;
  const nv = ctx.grid.voxels[nIdx]!;
  if (nv <= 0 || ctx.grid.customTags[nIdx] !== null) return false;
  const nD = ctx.descs[nv]!;
  if (nD.solidOpaque || (desc.material === 'glass' && nv === own)) return false;
  // Distant tiers read foliage as a shell: faces between cutout leaf voxels are never seen.
  if (shadesLeaves(desc) && shadesLeaves(nD) && nD.shape === 'full') return false;
  return nD.shape !== 'pane' && nD.shape !== 'door';
};

export const fillCols = (ctx: LodCtx, tile: string, src: readonly number[]) => {
  if (!ctx.horizon) {
    for (let i = 0; i < 12; i += 1) ctx.cols[i] = src[i]!;
    return;
  }
  const alb = tileAlbedo(ctx, tile);
  for (let i = 0; i < 12; i += 3) {
    ctx.cols[i] = clamp01(alb[0] * src[i]!);
    ctx.cols[i + 1] = clamp01(alb[1] * src[i + 1]!);
    ctx.cols[i + 2] = clamp01(alb[2] * src[i + 2]!);
  }
};

export const batchFor = (
  ctx: LodCtx,
  layer: BlockRenderLayer,
  tile: string,
  isFull: boolean,
): BatchDraft => {
  if (!ctx.horizon) return (isFull ? ctx.full : ctx.nonRep).get(layer, tile);
  return ctx.nonRep.getOrCreateRaw('lod2', () => createBatchDraft('opaque', '', ''));
};

export const pushLodQuad = (
  ctx: LodCtx,
  b: BatchDraft,
  dir: CubeFaceDirection,
  cols: readonly number[],
  flip: boolean,
) => {
  const prev = b.uvs.length;
  pushQuad(b, dir, ctx.from, ctx.to, ctx.uvs, cols, flip);
  if (ctx.horizon) b.uvs.truncate(prev);
};
