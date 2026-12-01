import { clamp01 } from '@ashfox/internal-contracts';
import type { CubeFaceDirection } from '../../../model/scene';
import type { CardinalFacing } from '../../../project/structure/contract';
import { parseSurfaceColor } from '../../../textures/color';
import { hexToOklch, oklchToHex } from '../../../textures/oklch';
import { BatchStore, createBatchDraft, pushQuad, type BatchDraft } from './batch';
import type { BlockDescriptor, BlockRenderLayer } from '../tiles/blocks';
import type { StructureGrid, StructureLightingField } from '../contract';
import { computeFaceShade, FACE_BASIS } from './lighting';
import type { CachedBlockState } from './shapes';
import { paintTileRects } from '../tiles/tiles';
import { isInsideEnclosedRoom, linearToSrgb } from '../weather/vertexWeather';

export const DIRS6: readonly CubeFaceDirection[] = ['north', 'south', 'east', 'west', 'up', 'down'];
export const CARDINALS: readonly CardinalFacing[] = ['north', 'south', 'east', 'west'];

export type P3 = readonly [number, number, number];
export type Box = { from: P3; to: P3 };

export interface LodCtx {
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
  cols: readonly number[];
}

export const shOf = (c: LodCtx, p: P3, d: CubeFaceDirection, em: boolean, ao: boolean) =>
  computeFaceShade(c.grid, c.descs, c.light, p[0], p[1], p[2], d, em, c.grid.size[1], ao);

export const faceAxes = (d: CubeFaceDirection): readonly [0 | 1 | 2, 0 | 1 | 2, 0 | 1 | 2] =>
  d === 'up' || d === 'down' ? [1, 0, 2] : d === 'east' || d === 'west' ? [0, 2, 1] : [2, 0, 1];

const srgbLin = (c: number) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);

const tileAlbedo = (ctx: LodCtx, tile: string): P3 => {
  const hit = ctx.albedo.get(tile);
  if (hit) return hit;
  let [l, a, b, w] = [0, 0, 0, 0];
  for (const r of paintTileRects(tile, 1, ctx.grid.seed, 0)) {
    if (r.alpha === 0) continue;
    const area = r.w * r.h;
    const ok = hexToOklch(r.color);
    const rad = (ok.h * Math.PI) / 180;
    l += ok.l * area;
    a += ok.c * Math.cos(rad) * area;
    b += ok.c * Math.sin(rad) * area;
    w += area;
  }
  let res: P3 = [0.5, 0.5, 0.5];
  if (w > 0) {
    const ch = Math.hypot(a / w, b / w);
    const h = ch < 1e-6 ? 0 : ((Math.atan2(b / w, a / w) * 180) / Math.PI + 360) % 360;
    const rgb = parseSurfaceColor(oklchToHex({ l: l / w, c: ch, h }));
    res = [srgbLin(rgb.r / 255), srgbLin(rgb.g / 255), srgbLin(rgb.b / 255)];
  }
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
      const n = FACE_BASIS[dir].normal;
      const nIdx = floodIdx(g, l, mask, [cx + n[0], cy + n[1], cz + n[2]]);
      if (nIdx >= 0) [mask[nIdx], q[tail++]] = [1, nIdx];
    }
  }
  return mask;
};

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
  if (nD.solidOpaque || (desc.top === 'glass' && nv === own)) return false;
  return nD.shape !== 'pane' && nD.shape !== 'door';
};

export const fillCols = (ctx: LodCtx, tile: string, src: readonly number[]) => {
  if (!ctx.horizon) {
    for (let i = 0; i < 12; i += 1) ctx.cols[i] = src[i]!;
    return;
  }
  const alb = tileAlbedo(ctx, tile);
  for (let i = 0; i < 12; i += 3) {
    ctx.cols[i] = linearToSrgb(clamp01(alb[0] * srgbLin(src[i]!)));
    ctx.cols[i + 1] = linearToSrgb(clamp01(alb[1] * srgbLin(src[i + 1]!)));
    ctx.cols[i + 2] = linearToSrgb(clamp01(alb[2] * srgbLin(src[i + 2]!)));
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
