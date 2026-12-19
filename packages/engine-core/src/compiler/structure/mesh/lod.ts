import {
  type BatchDraft,
  BatchStore,
  createBatchDraft,
  finalizeBatchDraft,
  pushQuad,
} from './batch';
import { computeFaceShade } from './lightBake';
import { type LocalBoxSpec, setVec3, slabBoxSpec } from './shapes';
import { packStructureBatches } from './atlasPack';
import { isBoxBoundaryOccluded, type P3 } from './greedyMask';
import type { CompiledModel } from '../../../model/compiled';
import { CUBE_FACE_FRAMES, type CubeFaceDirection } from '../../../model/scene';
import type { TextureAsset } from '../../../model/texture';
import { DEFAULT_ASHFOX_SETTINGS, type AshfoxBlockSettings } from '../../../settings/index';
import { clamp01, compareText } from '@ashfox/internal-contracts';
import type {
  StructureBakedMesh,
  StructureGrid,
  StructureLightingField,
  StructureLodLevels,
  StructurePropInstance,
} from '../contract';
import {
  cacheBlockState,
  cachedTileLinearRgb,
  isPillarSideRotated,
  tileForFace,
  writeQuadUv,
  writeQuadUvRotated,
  writeSpecBoxUv,
  type CachedBlockState,
} from './atlasTiles';
import { FACE_BASIS, isInsideEnclosedRoom, isNearEnclosedRoom } from './lighting';
import { CARDINALS, DIRS6, northForwardInstanceYaw } from '../spatial';
import { describeBlockState, type BlockDescriptor, type BlockRenderLayer } from '../tiles';
import { emitStructureCrownBatch, emitStructureTreeWood } from '../tree/structureTree';
import type { SurfaceCatalog } from '../../surface/surfaceLookup';

interface LodCtx {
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
  blockSettings: AshfoxBlockSettings;
  from: [number, number, number];
  to: [number, number, number];
  uvs: number[];
  cols: number[];
}

interface LodCell {
  key: string;
  layer: BlockRenderLayer;
  tile: string;
  flip: boolean;
  /** Quarter-turned tile (horizontal pillar side). */
  rotated: boolean;
  cols: readonly number[];
}

const shOf = (
  c: LodCtx,
  p: P3,
  d: CubeFaceDirection,
  em: boolean,
  ao: boolean,
): ReturnType<typeof computeFaceShade> =>
  computeFaceShade(c.grid, c.descs, c.light, p[0], p[1], p[2], d, em, c.grid.size[1], ao);

const faceAxes = (d: CubeFaceDirection): readonly [0 | 1 | 2, 0 | 1 | 2, 0 | 1 | 2] =>
  CUBE_FACE_FRAMES[d].axes;

const tileAlbedo = (ctx: LodCtx, tile: string): P3 =>
  cachedTileLinearRgb(ctx.catalog, tile, ctx.albedo, [0.5, 0.5, 0.5], ctx.blockSettings);

const floodIdx = (g: StructureGrid, l: StructureLightingField, m: Uint8Array, p: P3) => {
  const [x, y, z] = p;
  const [w, h, d] = g.size;
  if (x < 0 || x >= w || y < 0 || y >= h || z < 0 || z >= d) return -1;
  const idx = (y * d + z) * w + x;
  if (m[idx] !== 0 || g.voxels[idx]! > 0 || l.sky[idx]! < 64) return -1;
  return isInsideEnclosedRoom(g, x, y, z) ? -1 : idx;
};

/** Flood-fills sky-connected exterior air cells to cull occluded interior rooms in LOD1/LOD2. */
const buildExtMask = (g: StructureGrid, l: StructureLightingField): Uint8Array => {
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

const isExt = (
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

const fillCols = (ctx: LodCtx, tile: string, src: readonly number[]) => {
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

const batchFor = (
  ctx: LodCtx,
  layer: BlockRenderLayer,
  tile: string,
  isFull: boolean,
): BatchDraft => {
  if (!ctx.horizon) return (isFull ? ctx.full : ctx.nonRep).get(layer, tile);
  return ctx.nonRep.getOrCreateRaw('lod2', () => createBatchDraft('opaque', '', ''));
};

const pushLodQuad = (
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

const S45 = Math.SQRT1_2;

const makeCell = (ctx: LodCtx, dir: CubeFaceDirection, p: P3): LodCell | null => {
  const [x, y, z] = p;
  const [w, _h, d] = ctx.grid.size;
  const idx = (y * d + z) * w + x;
  const vox = ctx.grid.voxels[idx]!;
  if (vox <= 0 || ctx.grid.customTags[idx] !== null) return null;
  const desc = ctx.descs[vox]!;
  if (desc.shape !== 'full' || desc.foliage || desc.furniture || desc.zone === 'interior')
    return null;
  const n = FACE_BASIS[dir].normal;
  if (!isExt(ctx, vox, desc, x + n[0], y + n[1], z + n[2])) return null;
  const state = ctx.states[vox]!;
  const tile = tileForFace(desc, dir, state, ctx.grid.auditProfile === 'tree');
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
const emitSlice = (ctx: LodCtx, dir: CubeFaceDirection, s: number, mask: (LodCell | null)[]) => {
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
            h,
            own.shape,
            null,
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
      tile: glow ? desc.paneGlow : desc.front,
      dirs: CARDINALS,
    };
  }
  if (desc.shape === 'door')
    return { layer: desc.layer, tile: desc.front, dirs: [st.facing] as const };
  if (desc.shape === 'slab') {
    return {
      layer: desc.layer,
      tile: desc.top,
      dirs: DIRS6,
      spec: slabBoxSpec(st.parsed.properties),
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
const emitNonFull = (ctx: LodCtx, vis: Uint8Array, idx: number): number => {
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

const buildInstances = (
  g: StructureGrid,
  l: StructureLightingField,
  m: Readonly<Record<string, CompiledModel>>,
  h: boolean,
) => {
  const out: StructurePropInstance[] = [];
  if (h) return out;
  const [w, _h, d] = g.size;
  const originY = g.originY ?? 0;
  for (const cp of g.customPlacements) {
    if (
      !m[cp.assetAlias] ||
      isInsideEnclosedRoom(g, cp.x, cp.y, cp.z) ||
      l.sky[(cp.y * d + cp.z) * w + cp.x]! < 64
    )
      continue;
    const translation: [number, number, number] = [
      cp.x - w / 2 + 0.5,
      cp.y + originY,
      cp.z - d / 2 + 0.5,
    ];
    out.push({
      assetKey: cp.assetAlias,
      translation,
      rotation: northForwardInstanceYaw(cp.facing),
    });
  }
  return out;
};

const packTier = (ctx: LodCtx, tileTextureCache?: Map<string, TextureAsset>) => {
  return ctx.horizon
    ? {
        batches: [...ctx.nonRep.values()]
          .filter((b) => b.indices.length > 0)
          .map((batch) => finalizeBatchDraft(batch, ctx.grid.originY ?? 0)),
        textures: {},
      }
    : packStructureBatches(
        ctx.full.batches,
        ctx.rep,
        ctx.nonRep.batches,
        ctx.grid,
        ctx.catalog,
        ctx.blockSettings,
        tileTextureCache,
      );
};

const buildTier = (
  catalog: SurfaceCatalog,
  grid: StructureGrid,
  descs: readonly BlockDescriptor[],
  states: readonly CachedBlockState[],
  light: StructureLightingField,
  ext: Uint8Array,
  models: Readonly<Record<string, CompiledModel>>,
  horizon: boolean,
  blockSettings: AshfoxBlockSettings,
  tileTextureCache?: Map<string, TextureAsset>,
): StructureBakedMesh => {
  const ctx: LodCtx = {
    catalog,
    grid,
    descs,
    states,
    light,
    ext,
    full: new BatchStore(),
    rep: new Set(),
    nonRep: new BatchStore(),
    albedo: new Map(),
    horizon,
    blockSettings,
    from: [0, 0, 0],
    to: [0, 0, 0],
    uvs: new Array<number>(8),
    cols: new Array<number>(12),
  };
  let [raw, merged, other] = [0, 0, 0];
  for (const dir of DIRS6) {
    const [ax, uAx, vAx] = faceAxes(dir);
    const mask = new Array<LodCell | null>(grid.size[uAx] * grid.size[vAx]).fill(null);
    for (let s = 0; s < grid.size[ax]; s += 1) {
      const r = emitSlice(ctx, dir, s, mask);
      [raw, merged] = [raw + r.raw, merged + r.merged];
    }
  }
  const vol = grid.size[0] * grid.size[1] * grid.size[2];
  const vis = new Uint8Array(vol);
  for (let i = 0; i < vol; i += 1) other += emitNonFull(ctx, vis, i);
  const woodQuads = emitStructureTreeWood(
    grid,
    light,
    ctx.nonRep,
    horizon ? 2 : 1,
    grid.size[1],
    horizon,
    blockSettings,
    catalog,
  );
  const packed = packTier(ctx, tileTextureCache);
  const crown = emitStructureCrownBatch(catalog, grid, light, horizon ? 2 : 1, blockSettings);
  const allBatches = crown.batch ? [...packed.batches, crown.batch] : packed.batches;
  const sortedBatches = [...allBatches].sort(
    (a, b) => compareText(a.layer, b.layer) || compareText(a.textureId, b.textureId),
  );
  return {
    batches: sortedBatches,
    textures: crown.batch ? { ...packed.textures, ...crown.textures } : packed.textures,
    instances: buildInstances(grid, light, models, horizon),
    rawFaceCount: raw + other + woodQuads,
    mergedQuadCount: merged + other + woodQuads,
    trimCount: 0,
  };
};

export const buildStructureLodLevels = (
  catalog: SurfaceCatalog,
  grid: StructureGrid,
  lighting: StructureLightingField,
  customModels: Readonly<Record<string, CompiledModel>>,
  options?: {
    readonly descriptors?: readonly BlockDescriptor[];
    readonly tileTextureCache?: Map<string, TextureAsset>;
    readonly blockSettings?: AshfoxBlockSettings;
  },
): StructureLodLevels => {
  const descs = options?.descriptors ?? grid.states.map(describeBlockState);
  const states: CachedBlockState[] = grid.states.map(cacheBlockState);
  const blockSettings = options?.blockSettings ?? DEFAULT_ASHFOX_SETTINGS.blocks;
  const ext = buildExtMask(grid, lighting);
  return {
    lod1: buildTier(
      catalog,
      grid,
      descs,
      states,
      lighting,
      ext,
      customModels,
      false,
      blockSettings,
      options?.tileTextureCache,
    ),
    lod2: buildTier(
      catalog,
      grid,
      descs,
      states,
      lighting,
      ext,
      customModels,
      true,
      blockSettings,
      options?.tileTextureCache,
    ),
  };
};
