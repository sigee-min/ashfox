import {
  planeRows,
  brickField,
  cellIndices,
  readCell,
  writeCell,
  type BrickField,
} from '../bricks';
import { skyValue, structureFaceSpans } from './lighting';

import {
  type BatchDraft,
  BatchStore,
  createBatchDraft,
  finalizeBatchDraft,
  pushQuad,
  writeSpecBoxBounds,
} from './batch';
import { computeFaceShade, type MutableFaceShadeInfo } from './lightBake';
import { type LocalBoxSpec, slabBoxSpec } from './shapes';
import { packStructureBatches } from './atlasPack';
import { isBoxBoundaryOccluded, isOpaqueCube, writeSliceBounds, type P3 } from './greedyMask';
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
  tileForBoxFace,
  tileForFace,
  writeQuadUv,
  writeQuadUvRotated,
  writeSpecBoxUv,
  type CachedBlockState,
} from './atlasTiles';
import { shapeBoxSpecs, shapeRecipeRequirements } from './subvoxel';
import { FACE_BASIS, isInsideEnclosedRoom } from './lighting';
import {
  CARDINALS,
  DIRS6,
  isInteriorRoomAirCell,
  nativeVoxelAt,
  northForwardInstanceYaw,
} from '../spatial';
import { describeBlockState, type BlockDescriptor, type BlockRenderLayer } from '../tiles';
import {
  buildCoarseLeafCells,
  emitVoxelFoliageBatch,
  forEachCoarseLeafCell,
  isCoarseLeafOccupied,
} from './foliageBatch';
import type { SurfaceCatalog } from '../../surface/surfaceLookup';

type Vec3Mut = [number, number, number];
interface LodCtx {
  spans: ReturnType<typeof structureFaceSpans>;
  catalog: SurfaceCatalog;
  grid: StructureGrid;
  strides: readonly [number, number, number];
  hasEnc: boolean;
  descs: readonly BlockDescriptor[];
  exterior: readonly (BlockDescriptor | undefined)[];
  states: readonly CachedBlockState[];
  light: StructureLightingField;
  ext: (idx: number) => boolean;
  full: BatchStore;
  rep: Set<string>;
  nonRep: BatchStore;
  albedo: Map<string, P3>;
  horizon: boolean;
  blockSettings: AshfoxBlockSettings;
  from: Vec3Mut;
  to: Vec3Mut;
  pos: Vec3Mut;
  uvs: number[];
  cols: number[];
  shade: MutableFaceShadeInfo;
  mask: Int32Array;
  voxDirKey: Int32Array;
  keyMap: Map<string, number>;
  keyLayer: BlockRenderLayer[];
  keyTile: string[];
  keyRot: boolean[];
  slabs: (LocalBoxSpec | undefined)[];
  raw: number;
  merged: number;
}

const DEFAULT_ALBEDO: P3 = [0.5, 0.5, 0.5];
const FULL_BOX_SPEC = { from: [0, 0, 0] as P3, to: [16, 16, 16] as P3 };
const S45 = Math.SQRT1_2;

const shadeCell = (
  ctx: LodCtx,
  x: number,
  y: number,
  z: number,
  dir: CubeFaceDirection,
  tile: string,
  em: boolean,
  ao: boolean,
): boolean => {
  computeFaceShade(
    ctx.grid,
    ctx.descs,
    ctx.light,
    x,
    y,
    z,
    dir,
    em,
    ctx.grid.size[1],
    ao,
    ctx.cols,
    ctx.shade,
  );
  if (ctx.horizon) {
    const alb = cachedTileLinearRgb(
      ctx.catalog,
      tile,
      ctx.albedo,
      DEFAULT_ALBEDO,
      ctx.blockSettings,
    );
    for (let i = 0; i < 12; i += 3) {
      ctx.cols[i] = clamp01(alb[0] * ctx.cols[i]!);
      ctx.cols[i + 1] = clamp01(alb[1] * ctx.cols[i + 1]!);
      ctx.cols[i + 2] = clamp01(alb[2] * ctx.cols[i + 2]!);
    }
  }
  return ctx.shade.flip;
};

/** Resolve exterior connectivity only from exposed faces. Unblocked shafts
 * above the last occupied cell connect directly to the upper boundary. */
function buildExtMask(g: StructureGrid, l: StructureLightingField, hasEnc: boolean) {
  const [w, h, d] = g.size,
    area = w * d;
  const top = new Map<number, number>();
  for (const i of cellIndices(g.voxels, 1)) top.set(i % area, Math.floor(i / area));
  const ceiling = hasEnc
    ? g.rooms.reduce((y, r) => (r.enclosed ? Math.max(y, r.to[1]) : y), -1)
    : -1;
  const marked = brickField(g.size);
  const classify = (i: number) => {
    if (readCell(g.voxels, i) > 0) return -1;
    const x = i % w,
      z = Math.floor(i / w) % d,
      y = Math.floor(i / area);
    if (hasEnc && isInsideEnclosedRoom(g, x, y, z)) return -1;
    if (x === 0 || x === w - 1 || z === 0 || z === d - 1 || y === h - 1) return 1;
    if (skyValue(l.sky, i) < 64) return -1;
    if (y > ceiling && y > (top.get(i % area) ?? -1)) return 1;
    return readCell(marked, i);
  };
  return exteriorFlood(marked, w, area, classify);
}
function exteriorFlood(
  marked: ReturnType<typeof brickField>,
  w: number,
  area: number,
  classify: (i: number) => number,
) {
  return (start: number) => {
    const first = classify(start);
    if (first) return first === 1;
    const queue = [start];
    writeCell(marked, start, -1);
    for (let k = 0; k < queue.length; k++) {
      const i = queue[k]!;
      for (const n of [i + area, i + 1, i - 1, i + w, i - w, i - area]) {
        if (n < 0) continue;
        const known = classify(n);
        if (known === 1) {
          for (const j of queue) writeCell(marked, j, 1);
          return true;
        }
        if (known !== 0) continue;
        writeCell(marked, n, -1);
        queue.push(n);
      }
    }
    return false;
  };
}

const shadesLeaves = (d: BlockDescriptor) => d.foliage || d.clinging;

const isExt = (
  ctx: LodCtx,
  own: number,
  desc: BlockDescriptor,
  nx: number,
  ny: number,
  nz: number,
) => {
  const s = ctx.grid.size;
  if (ny < 0) return false;
  if (nx < 0 || nx >= s[0] || ny >= s[1] || nz < 0 || nz >= s[2]) return true;
  const nIdx = (ny * s[2] + nz) * s[0] + nx;
  if (ctx.ext(nIdx)) return true;
  if (ctx.hasEnc && isInsideEnclosedRoom(ctx.grid, nx, ny, nz)) return false;
  const nv = readCell(ctx.grid.voxels, nIdx);
  if (nv <= 0 || ctx.grid.customTags.has(nIdx)) return false;
  const nD = ctx.exterior[nv];
  if (!nD) return true;
  if (isOpaqueCube(nD) || (desc.boundary === 'transmitting' && nv === own)) return false;
  // Distant tiers read foliage as a shell: faces between cutout leaf voxels are never seen.
  if (shadesLeaves(desc) && shadesLeaves(nD) && nD.shape === 'full') return false;
  return nD.shape !== 'pane' && nD.shape !== 'door';
};

const batchFor = (ctx: LodCtx, layer: BlockRenderLayer, tile: string, full: boolean): BatchDraft =>
  ctx.horizon
    ? ctx.nonRep.getOrCreateRaw('lod2', () => createBatchDraft('opaque', '', ''))
    : (full ? ctx.full : ctx.nonRep).get(layer, tile);

const pushLodQuad = (ctx: LodCtx, b: BatchDraft, dir: CubeFaceDirection, flip: boolean): void => {
  const prev = b.uvs.length;
  pushQuad(b, dir, ctx.from, ctx.to, ctx.uvs, ctx.cols, flip);
  if (ctx.horizon) b.uvs.truncate(prev);
};

const resolveKeyId = (ctx: LodCtx, vox: number, dir: CubeFaceDirection, dirIdx: number): number => {
  const slot = vox * 6 + dirIdx;
  const cached = ctx.voxDirKey[slot]!;
  if (cached !== 0) return cached;
  const desc = ctx.exterior[vox];
  if (!desc || (desc.shape !== 'full' && desc.shape !== 'slab') || desc.foliage) {
    return (ctx.voxDirKey[slot] = -1);
  }
  const state = ctx.states[vox]!;
  const slab = desc.shape === 'slab';
  const tile = slab ? desc.top : tileForFace(desc, dir, state, ctx.grid.auditProfile === 'tree');
  const rotated = !ctx.horizon && isPillarSideRotated(desc, dir, state.axis);
  const key = slab
    ? `slab:${vox}`
    : ctx.horizon
      ? tile
      : `${desc.layer}|${tile}${rotated ? '|r' : ''}`;
  let id = ctx.keyMap.get(key);
  if (id === undefined) {
    id = ctx.keyLayer.length;
    ctx.keyMap.set(key, id);
    ctx.keyLayer.push(desc.layer);
    ctx.keyTile.push(tile);
    ctx.keyRot.push(rotated);
    ctx.slabs.push(slab ? slabBoxSpec(state.parsed.properties) : undefined);
  }
  return (ctx.voxDirKey[slot] = id);
};

// A half slab exposes its inset cap even when the next cell is solid.
const visibleSlabFace = (ctx: LodCtx, spec: LocalBoxSpec, vox: number, dir: CubeFaceDirection) => {
  const [x, y, z] = ctx.pos;
  if (ctx.hasEnc && isInteriorRoomAirCell(ctx.grid, x, y, z)) return false;
  const frame = CUBE_FACE_FRAMES[dir];
  if (
    isBoxBoundaryOccluded(
      ctx.grid,
      ctx.exterior,
      ctx.grid.size[1],
      'slab',
      null,
      spec,
      x,
      y,
      z,
      frame.index,
    )
  )
    return false;
  const [dx, dy, dz] = frame.normal;
  return dy !== 0 || nativeVoxelAt(ctx.grid, x + dx, y, z + dz) !== vox;
};

const fillSlice = (
  rows: ReturnType<typeof planeRows>,
  ctx: LodCtx,
  dir: CubeFaceDirection,
  dirIdx: number,
  s: number,
): number => {
  const { mask, descs, strides, pos } = ctx;
  const { voxels, customTags: tags, size } = ctx.grid;
  const axes = CUBE_FACE_FRAMES[dir].axes;
  const ax = axes[0];
  const uAx = axes[1];
  const vAx = axes[2];
  const uLen = size[uAx];
  const vLen = size[vAx];
  const sS = strides[ax];
  const uS = strides[uAx];
  const vS = strides[vAx];
  const n = FACE_BASIS[dir].normal;
  pos[ax] = s;
  let raw = 0;
  for (let v = 0; v < vLen; v += 1) {
    pos[vAx] = v;
    const rowIdx = s * sS + v * vS;
    const rowMask = v * uLen;
    for (const start of rows(s, v))
      for (let u = start; u < Math.min(start + 16, uLen); u++) {
        pos[uAx] = u;
        const idx = rowIdx + u * uS;
        const vox = readCell(voxels, idx);
        const k =
          vox > 0 && (tags.get(idx) ?? null) === null ? resolveKeyId(ctx, vox, dir, dirIdx) : 0;
        const slab = ctx.slabs[k];
        const ok = slab
          ? visibleSlabFace(ctx, slab, vox, dir)
          : k > 0 && isExt(ctx, vox, descs[vox]!, pos[0] + n[0], pos[1] + n[1], pos[2] + n[2]);
        mask[rowMask + u] = ok ? k : 0;
        if (ok) raw += 1;
      }
  }
  return raw;
};

function takeRectangle(
  mask: Int32Array,
  k: number,
  u: number,
  v: number,
  uLen: number,
  vLen: number,
) {
  const rowMask = v * uLen;
  let mw = 1;
  while (mw < 255 && u + mw < uLen && mask[rowMask + u + mw] === k) mw += 1;
  let mh = 1;
  outer: while (mh < 255 && v + mh < vLen) {
    const row = (v + mh) * uLen + u;
    for (let t = 0; t < mw; t += 1) if (mask[row + t] !== k) break outer;
    mh += 1;
  }
  for (let dy = 0; dy < mh; dy += 1) mask.fill(0, (v + dy) * uLen + u, (v + dy) * uLen + u + mw);
  return [mw, mh] as const;
}

function emitSpan(
  ctx: LodCtx,
  dir: CubeFaceDirection,
  k: number,
  s: number,
  u: number,
  v: number,
  mw: number,
  mh: number,
) {
  const { pos, from, to } = ctx;
  const [ax, uAx, vAx] = CUBE_FACE_FRAMES[dir].axes;
  const slab = ctx.slabs[k];
  pos[ax] = s;
  pos[uAx] = u;
  pos[vAx] = v;
  const layer = ctx.keyLayer[k]!;
  const tile = ctx.keyTile[k]!;
  const flip = shadeCell(ctx, pos[0], pos[1], pos[2], dir, tile, layer === 'emissive', true);
  writeSliceBounds(ax, s, u, v, mw, mh, ctx.grid.size[0] / 2, ctx.grid.size[2] / 2, from, to);
  const low = (slab?.from[1] ?? 0) / 16,
    high = (slab?.to[1] ?? 16) / 16;
  from[1] += low;
  to[1] -= 1 - high;
  (ctx.keyRot[k] ? writeQuadUvRotated : writeQuadUv)(
    ctx.uvs,
    0,
    vAx === 1 ? 1 - high : 0,
    mw,
    vAx === 1 ? mh - 1 + high - low : mh,
  );
  const b = batchFor(ctx, layer, tile, true);
  if (!ctx.horizon && (mw > 1 || mh > 1)) ctx.rep.add(`${layer}:${b.textureId}`);
  pushLodQuad(ctx, b, dir, flip);
  ctx.merged += 1;
}

/** Greedily merges and emits exterior block and slab quads for one slice along `dir`. */
const emitSlice = (
  rows: ReturnType<typeof planeRows>,
  ctx: LodCtx,
  dir: CubeFaceDirection,
  dirIdx: number,
  s: number,
): void => {
  const raw = fillSlice(rows, ctx, dir, dirIdx, s);
  if (raw === 0) return;
  ctx.raw += raw;
  const {
    mask,
    grid: { size },
  } = ctx;
  const [, uAx, vAx] = CUBE_FACE_FRAMES[dir].axes;
  const uLen = size[uAx],
    vLen = size[vAx];
  for (let v = 0; v < vLen; v += 1) {
    const rowMask = v * uLen;
    for (const start of rows(s, v))
      for (let u = start; u < Math.min(start + 16, uLen); u++) {
        const k = mask[rowMask + u]!;
        if (k === 0) continue;
        const slab = ctx.slabs[k];
        // Side spans cannot cross the half-block gap between stacked slab rows.
        const [width, height] = takeRectangle(
          mask,
          k,
          u,
          v,
          uLen,
          slab && vAx === 1 ? v + 1 : vLen,
        );
        ctx.spans(CUBE_FACE_FRAMES[dir], s, u, v, width, height, (u, v, mw, mh) => {
          emitSpan(ctx, dir, k, s, u, v, mw, mh);
        });
      }
  }
};

const emitQuads = (
  ctx: LodCtx,
  x: number,
  y: number,
  z: number,
  layer: BlockRenderLayer,
  tile: string | ((dir: CubeFaceDirection) => string),
  dirs: readonly CubeFaceDirection[],
  spec?: LocalBoxSpec,
): number => {
  const sz = ctx.grid.size;
  writeSpecBoxBounds(ctx.from, ctx.to, [x, y, z], spec ?? FULL_BOX_SPEC, sz[0] / 2, sz[2] / 2);
  const own = ctx.descs[readCell(ctx.grid.voxels, (y * sz[2] + z) * sz[0] + x)]!;
  let count = 0;
  for (const dir of dirs) {
    const bit = CUBE_FACE_FRAMES[dir].bit;
    if (spec?.skipMask && (spec.skipMask & bit) !== 0) continue;
    const n = FACE_BASIS[dir].normal;
    if (
      spec
        ? isBoxBoundaryOccluded(
            ctx.grid,
            ctx.exterior,
            sz[1],
            own.shape,
            null,
            spec,
            x,
            y,
            z,
            CUBE_FACE_FRAMES[dir].index,
          )
        : !isExt(ctx, 0, own, x + n[0], y + n[1], z + n[2])
    )
      continue;
    const dirTile = typeof tile === 'string' ? tile : tile(dir);
    const flip = shadeCell(ctx, x, y, z, dir, dirTile, layer === 'emissive', false);
    if (spec) writeSpecBoxUv(dir, spec, ctx.uvs);
    else writeQuadUv(ctx.uvs, 0, 0, 1, 1);
    pushLodQuad(ctx, batchFor(ctx, layer, dirTile, false), dir, flip);
    count += 1;
  }
  return count;
};

const emitSubvoxelBoxes = (
  ctx: LodCtx,
  x: number,
  y: number,
  z: number,
  desc: BlockDescriptor,
  st: CachedBlockState,
): number => {
  const trimTile = shapeRecipeRequirements(desc).needsTrim ? desc.side : '';
  const specs = shapeBoxSpecs(desc, st.parsed, st.facing, false, trimTile);
  const tree = ctx.grid.auditProfile === 'tree';
  let count = 0;
  for (const spec of specs) {
    const layer = spec.layer ?? desc.layer;
    count += emitQuads(
      ctx,
      x,
      y,
      z,
      layer,
      (dir) => tileForBoxFace(desc, spec, dir, st, tree),
      DIRS6,
      spec,
    );
  }
  return count;
};

const isEligibleNonFull = (ctx: LodCtx, idx: number, x: number, y: number, z: number): boolean => {
  const v = readCell(ctx.grid.voxels, idx);
  if (v <= 0 || ctx.grid.customTags.has(idx)) return false;
  const desc = ctx.exterior[v];
  if (!desc || desc.shape === 'full') return false;
  return !(ctx.hasEnc && isInteriorRoomAirCell(ctx.grid, x, y, z));
};

const emitStair = (
  ctx: LodCtx,
  vis: BrickField,
  idx: number,
  x: number,
  y: number,
  z: number,
): void => {
  const v = readCell(ctx.grid.voxels, idx);
  if (readCell(vis, idx) !== 0 || !isEligibleNonFull(ctx, idx, x, y, z)) return;
  writeCell(vis, idx, 1);
  const [desc, st] = [ctx.descs[v]!, ctx.states[v]!];
  const [f, top] = [st.facing, st.parsed.properties.half === 'top'];
  const [ax, back] = [f === 'north' || f === 'south', f === 'south' || f === 'east'];
  const [dx, dz] = [ax ? 1 : 0, ax ? 0 : 1];
  const sz = ctx.grid.size;
  let len = 1;
  for (let nx = x + dx, nz = z + dz; nx < sz[0] && nz < sz[2]; nx += dx, nz += dz) {
    const nIdx = (y * sz[2] + nz) * sz[0] + nx;
    if (
      readCell(vis, nIdx) !== 0 ||
      readCell(ctx.grid.voxels, nIdx) !== v ||
      !isEligibleNonFull(ctx, nIdx, nx, y, nz)
    )
      break;
    writeCell(vis, nIdx, 1);
    len += 1;
  }
  const [xs, zs] = [x - sz[0] / 2, z - sz[2] / 2];
  const [xe, ze] = [xs + (ax ? len : 1), zs + (ax ? 1 : len)];
  const [yT, yB] = top ? [y + 1, y] : [y, y + 1];
  const [lo, hi] = ax ? [zs, ze] : [xs, xe];
  const [bC, tC] = back ? [hi, lo] : [lo, hi];
  const [ny, nz] = [top ? -S45 : S45, back ? -S45 : S45];
  shadeCell(ctx, x, y, z, 'up', desc.top, false, false);
  const b = batchFor(ctx, desc.layer, desc.top, false);
  const base = b.positions.length / 3;
  if (ax) {
    b.positions.push3(xs, yT, tC);
    b.positions.push3(xe, yT, tC);
    b.positions.push3(xe, yB, bC);
    b.positions.push3(xs, yB, bC);
  } else {
    b.positions.push3(tC, yT, zs);
    b.positions.push3(tC, yT, ze);
    b.positions.push3(bC, yB, ze);
    b.positions.push3(bC, yB, zs);
  }
  const sNx = ax ? 0 : nz;
  const sNz = ax ? nz : 0;
  for (let i = 0; i < 4; i += 1) {
    b.normals.push3(sNx, ny, sNz);
    b.colors.push3(ctx.cols[0]!, ctx.cols[1]!, ctx.cols[2]!);
    if (!ctx.horizon) b.uvs.push2(i === 1 || i === 2 ? 1 : 0, i >= 2 ? 1 : 0);
  }
  if ((f === 'south' || f === 'west') !== top)
    b.indices.push6(base, base + 2, base + 1, base, base + 3, base + 2);
  else b.indices.push6(base, base + 1, base + 2, base, base + 2, base + 3);
  ctx.raw += len;
  ctx.merged += 1;
};

const COARSE_LOD_FOLIAGE_FACTOR = 2;

const emitCoarseHorizonLeaves = (ctx: LodCtx): void => {
  const coarse = buildCoarseLeafCells(
    ctx.grid,
    ctx.descs,
    ctx.grid.size[1],
    COARSE_LOD_FOLIAGE_FACTOR,
  );
  forEachCoarseLeafCell(
    ctx.grid,
    coarse,
    ctx.grid.size[1],
    ctx.from,
    ctx.to,
    (cx, cy, cz, rx, ry, rz, rep) => {
      const tile = ctx.descs[readCell(ctx.grid.voxels, rep)]!.side;
      const batch = batchFor(ctx, 'opaque', tile, false);
      for (const dir of DIRS6) {
        const n = FACE_BASIS[dir].normal;
        if (isCoarseLeafOccupied(coarse, cx + n[0], cy + n[1], cz + n[2])) continue;
        const flip = shadeCell(ctx, rx, ry, rz, dir, tile, false, true);
        pushLodQuad(ctx, batch, dir, flip);
        ctx.raw += 1;
        ctx.merged += 1;
      }
    },
  );
};

const emitNonFull = (ctx: LodCtx, vis: BrickField, idx: number): void => {
  const v = readCell(ctx.grid.voxels, idx);
  if (v <= 0 || ctx.descs[v]!.shape === 'full' || ctx.descs[v]!.shape === 'slab') return;
  const y = Math.floor(idx / ctx.strides[1]);
  const rem = idx - y * ctx.strides[1];
  const z = Math.floor(rem / ctx.grid.size[0]);
  const x = rem - z * ctx.grid.size[0];
  const desc = ctx.descs[v]!;
  if (desc.shape === 'stair') {
    emitStair(ctx, vis, idx, x, y, z);
    return;
  }
  if (!isEligibleNonFull(ctx, idx, x, y, z)) return;
  const st = ctx.states[v]!;
  let count = 0;
  if (desc.shape === 'pane') {
    count = emitQuads(ctx, x, y, z, desc.layer, desc.front, CARDINALS);
  } else if (desc.shape === 'door') {
    count = emitQuads(ctx, x, y, z, desc.layer, desc.front, [st.facing]);
  } else if (!ctx.horizon && desc.shape !== 'sheet') {
    count = emitSubvoxelBoxes(ctx, x, y, z, desc, st);
  }
  ctx.raw += count;
  ctx.merged += count;
};

const buildInstances = (
  g: StructureGrid,
  l: StructureLightingField,
  m: Readonly<Record<string, CompiledModel>>,
  h: boolean,
  hasEnc: boolean,
): StructurePropInstance[] => {
  const out: StructurePropInstance[] = [];
  if (h) return out;
  const [w, _h, d] = g.size;
  const originY = g.originY ?? 0;
  for (const cp of g.customPlacements) {
    if (
      !m[cp.assetAlias] ||
      (hasEnc && isInsideEnclosedRoom(g, cp.x, cp.y, cp.z)) ||
      skyValue(l.sky, (cp.y * d + cp.z) * w + cp.x) < 64
    )
      continue;
    out.push({
      assetKey: cp.assetAlias,
      translation: [cp.x - w / 2 + 0.5, cp.y + originY, cp.z - d / 2 + 0.5],
      rotation: northForwardInstanceYaw(cp.facing),
    });
  }
  return out;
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
  const [w, h, d] = grid.size;
  const layerSize = w * d;
  const hasEnc = grid.rooms.some((r) => r.enclosed);
  const ext = buildExtMask(grid, lighting, hasEnc);
  const vis = brickField(grid.size);
  const ctx: LodCtx = {
    spans: structureFaceSpans(grid),
    catalog,
    grid,
    strides: [1, layerSize, w],
    hasEnc,
    descs,
    exterior: descs.map((d) => (d.furniture || d.zone === 'interior' ? undefined : d)),
    states,
    light: lighting,
    ext,
    full: new BatchStore(),
    rep: new Set(),
    nonRep: new BatchStore(),
    albedo: new Map(),
    horizon: false,
    blockSettings,
    from: [0, 0, 0],
    to: [0, 0, 0],
    pos: [0, 0, 0],
    uvs: new Array<number>(8),
    cols: new Array<number>(12),
    shade: { aoCode: 0, flip: false, skyByte: 255, colors: [] },
    mask: new Int32Array(Math.max(w * h, layerSize, h * d)),
    voxDirKey: new Int32Array(grid.states.length * 6),
    keyMap: new Map(),
    keyLayer: ['opaque'],
    keyTile: [''],
    keyRot: [false],
    slabs: [undefined],
    raw: 0,
    merged: 0,
  };
  const buildTier = (horizon: boolean): StructureBakedMesh => {
    ctx.full = new BatchStore();
    ctx.rep = new Set();
    ctx.nonRep = new BatchStore();
    ctx.horizon = horizon;
    ctx.voxDirKey.fill(0);
    ctx.keyMap.clear();
    ctx.keyLayer.length = 1;
    ctx.keyTile.length = 1;
    ctx.keyRot.length = 1;
    ctx.slabs.length = 1;
    ctx.raw = 0;
    ctx.merged = 0;
    vis.pages.clear();
    for (let dirIdx = 0; dirIdx < DIRS6.length; dirIdx += 1) {
      const dir = DIRS6[dirIdx]!;
      const rows = planeRows(grid.voxels, CUBE_FACE_FRAMES[dir].axes);
      const sliceLen = grid.size[CUBE_FACE_FRAMES[dir].axes[0]];
      for (let s = 0; s < sliceLen; s += 1) emitSlice(rows, ctx, dir, dirIdx, s);
    }
    for (const i of cellIndices(grid.voxels, 1)) emitNonFull(ctx, vis, i);
    if (horizon) {
      emitCoarseHorizonLeaves(ctx);
      return {
        batches: [...ctx.nonRep.values()]
          .filter((b) => b.indices.length > 0)
          .map((b) => finalizeBatchDraft(b, grid.originY ?? 0)),
        textures: {},
        instances: [],
        rawFaceCount: ctx.raw,
        mergedQuadCount: ctx.merged,
        trimCount: 0,
      };
    }
    const packed = packStructureBatches(
      ctx.full.batches,
      ctx.rep,
      ctx.nonRep.batches,
      grid,
      catalog,
      blockSettings,
      options?.tileTextureCache,
    );
    const crown = emitVoxelFoliageBatch(
      catalog,
      grid,
      lighting,
      descs,
      h,
      blockSettings,
      'struct_lod1_leaf_atlas',
      COARSE_LOD_FOLIAGE_FACTOR,
    );
    const allBatches = crown.batch ? [...packed.batches, crown.batch] : packed.batches;
    return {
      batches: [...allBatches].sort(
        (a, b) => compareText(a.layer, b.layer) || compareText(a.textureId, b.textureId),
      ),
      textures: crown.batch ? { ...packed.textures, ...crown.textures } : packed.textures,
      instances: buildInstances(grid, lighting, customModels, horizon, hasEnc),
      rawFaceCount: ctx.raw + crown.faceCount,
      mergedQuadCount: ctx.merged + crown.faceCount,
      trimCount: 0,
    };
  };
  return { lod1: buildTier(false), lod2: buildTier(true) };
};
