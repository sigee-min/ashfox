import type { CubeFaceDirection } from '../../../model/scene';
import type { BatchDraft } from './batch';
import type { BlockDescriptor, BlockRenderLayer } from '../tiles/blocks';
import { CARDINALS, DIRS6 } from '../gridQuery';
import { FACE_BASIS } from './lighting';
import {
  batchFor,
  faceAxes,
  fillCols,
  isExt,
  pushLodQuad,
  shOf,
  type LodCell,
  type LodCtx,
  type P3,
} from './lodContext';
import {
  isPillarSideRotated,
  tileForFace,
  writeQuadUv,
  writeQuadUvRotated,
  writeSpecBoxUv,
  type CachedBlockState,
} from './faceTexture';
import { setVec3 } from './shapes';
import { isBoxBoundaryOccluded } from './greedyMask';
import type { LocalBoxSpec } from './subvoxelBox';
import { isInsideEnclosedRoom, isNearEnclosedRoom } from '../weather/vertexWeather';

const S45 = Math.SQRT1_2;

const makeCell = (ctx: LodCtx, dir: CubeFaceDirection, p: P3): LodCell | null => {
  const [x, y, z] = p;
  const [w, _h, d] = ctx.grid.size;
  const idx = (y * d + z) * w + x;
  const vox = ctx.grid.voxels[idx]!;
  if (vox <= 0 || ctx.grid.customTags[idx] !== null) return null;
  const desc = ctx.descs[vox]!;
  if (desc.shape !== 'full' || desc.furniture || desc.zone === 'interior') return null;
  const n = FACE_BASIS[dir].normal;
  if (!isExt(ctx, vox, desc, x + n[0], y + n[1], z + n[2])) return null;
  const state = ctx.states[vox]!;
  const tile = tileForFace(desc, dir, state);
  const rotated = isPillarSideRotated(desc, dir, state.axis);
  const sh = shOf(ctx, p, dir, desc.layer === 'emissive', true);
  fillCols(ctx, tile, sh.colors);
  return {
    key: ctx.horizon ? tile : `${desc.layer}|${tile}${rotated ? '|r' : ''}`,
    layer: desc.layer,
    tile,
    flip: sh.flip,
    rotated: rotated && !ctx.horizon,
    cols: [...ctx.cols],
  };
};

const greedySpan = (
  mask: readonly (LodCell | null)[],
  uLen: number,
  vLen: number,
  u0: number,
  v0: number,
  key: string,
) => {
  let [mw, mh] = [1, 1];
  while (u0 + mw < uLen && mask[v0 * uLen + u0 + mw]?.key === key) mw += 1;
  outer: while (v0 + mh < vLen) {
    for (let k = 0; k < mw; k += 1) if (mask[(v0 + mh) * uLen + u0 + k]?.key !== key) break outer;
    mh += 1;
  }
  return { mw, mh };
};

/** Greedily merges and emits exterior full-block quads for one slice along `dir`. */
export const emitSlice = (
  ctx: LodCtx,
  dir: CubeFaceDirection,
  s: number,
  mask: (LodCell | null)[],
) => {
  const [ax, uAx, vAx] = faceAxes(dir);
  const [uLen, vLen] = [ctx.grid.size[uAx], ctx.grid.size[vAx]];
  const pos: [number, number, number] = [0, 0, 0];
  pos[ax] = s;
  let [raw, merged] = [0, 0];
  for (let i = 0; i < mask.length; i += 1) {
    [pos[uAx], pos[vAx]] = [i % uLen, Math.floor(i / uLen)];
    mask[i] = makeCell(ctx, dir, pos);
    if (mask[i]) raw += 1;
  }
  const off: P3 = [-ctx.grid.size[0] / 2, 0, -ctx.grid.size[2] / 2];
  for (let i = 0; i < mask.length; i += 1) {
    const c = mask[i];
    if (!c) continue;
    const [u, v] = [i % uLen, Math.floor(i / uLen)];
    const { mw, mh } = greedySpan(mask, uLen, vLen, u, v, c.key);
    for (let dy = 0; dy < mh; dy += 1)
      mask.fill(null, (v + dy) * uLen + u, (v + dy) * uLen + u + mw);
    [ctx.from[ax], ctx.to[ax]] = [s + off[ax]!, s + 1 + off[ax]!];
    [ctx.from[uAx], ctx.to[uAx]] = [u + off[uAx]!, u + mw + off[uAx]!];
    [ctx.from[vAx], ctx.to[vAx]] = [v + off[vAx]!, v + mh + off[vAx]!];
    (c.rotated ? writeQuadUvRotated : writeQuadUv)(ctx.uvs, 0, 0, mw, mh);
    const b = batchFor(ctx, c.layer, c.tile, true);
    if (!ctx.horizon && (mw > 1 || mh > 1)) ctx.rep.add(`${c.layer}:${b.textureId}`);
    pushLodQuad(ctx, b, dir, c.cols, c.flip);
    merged += 1;
  }
  return { raw, merged };
};

const emitQuads = (
  ctx: LodCtx,
  pos: P3,
  layer: BlockRenderLayer,
  tile: string,
  dirs: readonly CubeFaceDirection[],
  spec?: LocalBoxSpec,
) => {
  const [[x, y, z], [w, h, d]] = [pos, ctx.grid.size];
  const [f, t] = [spec?.from ?? [0, 0, 0], spec?.to ?? [16, 16, 16]];
  setVec3(ctx.from, x + f[0] / 16 - w / 2, y + f[1] / 16, z + f[2] / 16 - d / 2);
  setVec3(ctx.to, x + t[0] / 16 - w / 2, y + t[1] / 16, z + t[2] / 16 - d / 2);
  const own = ctx.descs[ctx.grid.voxels[(y * d + z) * w + x]!]!;
  let count = 0;
  for (const dir of dirs) {
    const n = FACE_BASIS[dir].normal;
    if (
      spec
        ? isBoxBoundaryOccluded(
            ctx.grid,
            ctx.descs,
            ctx.states,
            h,
            own.shape,
            spec,
            x,
            y,
            z,
            DIRS6.indexOf(dir),
          )
        : !isExt(ctx, 0, own, x + n[0], y + n[1], z + n[2])
    )
      continue;
    const sh = shOf(ctx, pos, dir, layer === 'emissive', false);
    fillCols(ctx, tile, sh.colors);
    if (spec) writeSpecBoxUv(dir, spec, ctx.uvs);
    else writeQuadUv(ctx.uvs, 0, 0, 1, 1);
    pushLodQuad(ctx, batchFor(ctx, layer, tile, false), dir, ctx.cols, sh.flip);
    count += 1;
  }
  return count;
};

const isEligibleNonFullCell = (
  ctx: LodCtx,
  idx: number,
  x: number,
  y: number,
  z: number,
): boolean => {
  const v = ctx.grid.voxels[idx]!;
  if (v <= 0 || ctx.grid.customTags[idx] !== null) return false;
  const desc = ctx.descs[v]!;
  if (desc.shape === 'full' || desc.furniture || desc.zone === 'interior') return false;
  return !isInsideEnclosedRoom(ctx.grid, x, y, z);
};

const isEligibleStairCell = (
  ctx: LodCtx,
  vis: Uint8Array,
  idx: number,
  x: number,
  y: number,
  z: number,
  expectedVoxel?: number,
): boolean => {
  if (vis[idx] !== 0) return false;
  const v = ctx.grid.voxels[idx]!;
  if (expectedVoxel !== undefined && v !== expectedVoxel) return false;
  return isEligibleNonFullCell(ctx, idx, x, y, z) && ctx.descs[v]!.shape === 'stair';
};

const stairLen = (ctx: LodCtx, vis: Uint8Array, pos: P3, v: number, ax: boolean) => {
  const [w, _h, d] = ctx.grid.size;
  const [dx, dz] = ax ? [1, 0] : [0, 1];
  let len = 1;
  for (let nx = pos[0] + dx, nz = pos[2] + dz; nx < w && nz < d; nx += dx, nz += dz) {
    const nIdx = (pos[1] * d + nz) * w + nx;
    if (!isEligibleStairCell(ctx, vis, nIdx, nx, pos[1], nz, v)) break;
    vis[nIdx] = 1;
    len += 1;
  }
  return len;
};

const pushWedge = (
  b: BatchDraft,
  cols: number[],
  uv: boolean,
  pts: number[][],
  sN: number[],
  ord: number[],
) => {
  const base = b.positions.length / 3;
  for (const p of pts) b.positions.push3(p[0]!, p[1]!, p[2]!);
  for (let i = 0; i < 4; i += 1) {
    b.normals.push3(sN[0]!, sN[1]!, sN[2]!);
    b.colors.push3(cols[0]!, cols[1]!, cols[2]!);
    if (uv) b.uvs.push2(i === 1 || i === 2 ? 1 : 0, i >= 2 ? 1 : 0);
  }
  for (const o of ord) b.indices.push(base + o);
};

const emitStair = (ctx: LodCtx, vis: Uint8Array, idx: number, pos: P3) => {
  if (!isEligibleStairCell(ctx, vis, idx, pos[0], pos[1], pos[2])) return 0;
  vis[idx] = 1;
  const v = ctx.grid.voxels[idx]!;
  const [desc, st, [w, _h, d]] = [ctx.descs[v]!, ctx.states[v]!, ctx.grid.size];
  const [f, top] = [st.facing, st.parsed.properties.half === 'top'];
  const [ax, back] = [f === 'north' || f === 'south', f === 'south' || f === 'east'];
  const len = stairLen(ctx, vis, pos, v, ax);
  const [xs, zs] = [pos[0] - w / 2, pos[2] - d / 2];
  const [xe, ze] = [xs + (ax ? len : 1), zs + (ax ? 1 : len)];
  const [yT, yB] = top ? [pos[1] + 1, pos[1]] : [pos[1], pos[1] + 1];
  const [lo, hi] = ax ? [zs, ze] : [xs, xe];
  const [bC, tC] = back ? [hi, lo] : [lo, hi];
  const pts = ax
    ? [
        [xs, yT, tC],
        [xe, yT, tC],
        [xe, yB, bC],
        [xs, yB, bC],
      ]
    : [
        [tC, yT, zs],
        [tC, yT, ze],
        [bC, yB, ze],
        [bC, yB, zs],
      ];
  const [ny, nz] = [top ? -S45 : S45, back ? -S45 : S45];
  const sN = ax ? [0, ny, nz] : [nz, ny, 0];
  const ord = (f === 'south' || f === 'west') !== top ? [0, 2, 1, 0, 3, 2] : [0, 1, 2, 0, 2, 3];
  const sh = shOf(ctx, pos, 'up', false, false);
  fillCols(ctx, desc.top, sh.colors);
  pushWedge(batchFor(ctx, desc.layer, desc.top, false), ctx.cols, !ctx.horizon, pts, sN, ord);
  return 2;
};

const nonFullSpec = (ctx: LodCtx, pos: P3, desc: BlockDescriptor, st: CachedBlockState) => {
  if (desc.shape === 'pane') {
    const glow = desc.glazed && isNearEnclosedRoom(ctx.grid, pos[0], pos[1], pos[2]);
    return {
      layer: (glow ? 'emissive' : desc.layer) as BlockRenderLayer,
      tile: glow ? 'window_glow' : desc.front,
      dirs: CARDINALS,
    };
  }
  if (desc.shape === 'door')
    return { layer: desc.layer, tile: desc.front, dirs: [st.facing] as const };
  if (desc.shape === 'slab') {
    const y0 = st.parsed.properties.type === 'top' ? 8 : 0;
    return {
      layer: desc.layer,
      tile: desc.top,
      dirs: DIRS6,
      spec: { from: [0, y0, 0] as P3, to: [16, y0 + 8, 16] as P3 },
    };
  }
  if (ctx.horizon || desc.shape !== 'wall') return null;
  const r = 4;
  return {
    layer: desc.layer,
    tile: desc.side,
    dirs: DIRS6,
    spec: { from: [8 - r, 0, 8 - r] as P3, to: [8 + r, 16, 8 + r] as P3 },
  };
};

/** Emits simplified non-full exterior geometry (stairs, panes, doors, slabs, walls) at `idx`. */
export const emitNonFull = (ctx: LodCtx, vis: Uint8Array, idx: number): number => {
  const v = ctx.grid.voxels[idx]!;
  if (v <= 0 || ctx.descs[v]!.shape === 'full') return 0;
  const [w, _h, d] = ctx.grid.size;
  const pos: P3 = [idx % w, Math.floor(idx / (w * d)), Math.floor(idx / w) % d];
  const desc = ctx.descs[v]!;
  if (desc.shape === 'stair') return emitStair(ctx, vis, idx, pos);
  if (!isEligibleNonFullCell(ctx, idx, pos[0], pos[1], pos[2])) return 0;
  const nf = nonFullSpec(ctx, pos, desc, ctx.states[v]!);
  return nf ? emitQuads(ctx, pos, nf.layer, nf.tile, nf.dirs, nf.spec) : 0;
};
