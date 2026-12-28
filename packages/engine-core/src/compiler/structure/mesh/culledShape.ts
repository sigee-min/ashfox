import { readCell } from '../bricks';
import { shapeBoxSpecs } from './subvoxel';
import { type LocalBoxSpec } from './shapes';
import { type StructureGrid, type StructureLightingField } from '../contract';
import { computeFaceShade } from './lightBake';
import {
  GRID_SLICE_AXES,
  NB_FACE_SCRATCH,
  NB_OCC_SCRATCH,
  SELF_OCC_SCRATCH,
  SLICE_MASK_SCRATCH,
} from './greedyMask';
import { type CubeFaceDirection, type CubeFaceFrame } from '../../../model/scene';
import { faceUvOrigin, tileForFace, writeQuadUv, type CachedBlockState } from './atlasTiles';
import { type BlockDescriptor, type BlockRenderLayer } from '../tiles';

export type EmitCulledQuadFn = (
  layer: BlockRenderLayer,
  tileId: string,
  dir: CubeFaceDirection,
  from: readonly [number, number, number],
  to: readonly [number, number, number],
  uvs: readonly number[],
  colors: readonly number[],
  flip: boolean,
  stretched?: boolean,
) => void;

const readNeighborFaceMask = (
  ctx: CulledShapeContext,
  nx: number,
  ny: number,
  nz: number,
  cfg: CubeFaceFrame,
): void => {
  const [w, _h, d] = ctx.grid.size;
  if (nx < 0 || nx >= w || ny < 0 || ny >= ctx.maxY || nz < 0 || nz >= d) {
    NB_FACE_SCRATCH.fill(0);
    return;
  }
  const idx = (ny * d + nz) * w + nx;
  const nv = readCell(ctx.grid.voxels,idx);
  const ndesc = nv > 0 && (ctx.grid.customTags.get(idx) ?? null) === null ? ctx.descriptors[nv]! : null;
  if (!ndesc) {
    NB_FACE_SCRATCH.fill(0);
    return;
  }
  if (ndesc.solidOpaque) {
    NB_FACE_SCRATCH.fill(1);
    return;
  }
  if (ndesc.shape !== 'stair' && ndesc.shape !== 'slab') {
    NB_FACE_SCRATCH.fill(0);
    return;
  }
  const ncached = ctx.parsedStates[nv]!;
  fillVoxelGrid4(shapeBoxSpecs(ndesc, ncached.parsed, ncached.facing), NB_OCC_SCRATCH);
  for (let v = 0; v < 4; v += 1)
    for (let u = 0; u < 4; u += 1)
      NB_FACE_SCRATCH[v * 4 + u] = occAt(NB_OCC_SCRATCH, cfg, cfg.normalSign > 0 ? 0 : 3, u, v);
};

const fillSliceFaceMask4 = (frame: CubeFaceFrame, s: number, out: Uint8Array): boolean => {
  const ns = s + frame.normalSign;
  const atEdge = ns < 0 || ns > 3;
  let any = false;
  for (let v = 0; v < 4; v += 1) {
    for (let u = 0; u < 4; u += 1) {
      const blocked = atEdge
        ? NB_FACE_SCRATCH[v * 4 + u]!
        : occAt(SELF_OCC_SCRATCH, frame, ns, u, v);
      const vis = occAt(SELF_OCC_SCRATCH, frame, s, u, v) && !blocked ? 1 : 0;
      out[v * 4 + u] = vis;
      if (vis) any = true;
    }
  }
  return any;
};

const greedySpan4 = (mask: Uint8Array, u0: number, v0: number): readonly [number, number] => {
  let mw = 1;
  while (u0 + mw < 4 && mask[v0 * 4 + u0 + mw] === 1) mw += 1;
  let mh = 1;
  outer: while (v0 + mh < 4) {
    for (let k = 0; k < mw; k += 1) if (mask[(v0 + mh) * 4 + u0 + k] !== 1) break outer;
    mh += 1;
  }
  return [mw, mh];
};

const writeGridBounds = (
  j: AxisEmitJob,
  s: number,
  u: number,
  v: number,
  mw: number,
  mh: number,
): void => {
  const [w, _h, d] = j.ctx.grid.size;
  const base = [j.origin[0] - w / 2, j.origin[1], j.origin[2] - d / 2] as const;
  const { from, to } = j.scratch;
  const [axis, ua, va] = j.cfg.axes;
  from[axis] = base[axis] + s * 0.25;
  from[ua] = base[ua] + u * 0.25;
  from[va] = base[va] + v * 0.25;
  to[axis] = base[axis] + (s + 1) * 0.25;
  to[ua] = base[ua] + (u + mw) * 0.25;
  to[va] = base[va] + (v + mh) * 0.25;
};

const clearSpan4 = (u: number, v: number, mw: number, mh: number): void => {
  for (let dy = 0; dy < mh; dy += 1)
    for (let dx = 0; dx < mw; dx += 1) SLICE_MASK_SCRATCH[(v + dy) * 4 + u + dx] = 0;
};

interface AxisEmitJob {
  readonly ctx: CulledShapeContext;
  readonly emitQuad: EmitCulledQuadFn;
  readonly cfg: CubeFaceFrame;
  readonly origin: readonly [number, number, number];
  readonly layer: BlockRenderLayer;
  readonly tileId: string;
  readonly scratch: CulledShapeScratch;
  readonly run?: GridRunSpan;
}

const emitGridRect4 = (
  j: AxisEmitJob,
  s: number,
  u: number,
  v: number,
  mw: number,
  mh: number,
  shade: ReturnType<typeof computeFaceShade>,
): number => {
  const { cfg, run, scratch: sc } = j;
  const axis = run?.axis ?? cfg.axes[0];
  const len = run && axis !== cfg.axes[0] ? run.len : 1;
  const alongU = axis === cfg.axes[1];
  // Identical neighbor masks repeat in each cell, but only full-axis spans touch.
  const stretched = len > 1 && (alongU ? mw : mh) === 4;
  const extension = stretched ? len - 1 : 0;
  const copies = stretched ? 1 : len;
  writeGridBounds(j, s, u, v, mw, mh);
  sc.to[axis] += extension;
  const [pu, pv] = faceUvOrigin(
    cfg.direction,
    u * 0.25,
    (u + mw) * 0.25,
    v * 0.25,
    (v + mh) * 0.25,
  );
  writeQuadUv(
    sc.uvs,
    pu,
    pv,
    mw * 0.25 + (alongU ? extension : 0),
    mh * 0.25 + (alongU ? 0 : extension),
  );
  for (let i = 0; i < copies; i += 1) {
    if (i > 0) {
      sc.from[axis] += 1;
      sc.to[axis] += 1;
    }
    j.emitQuad(
      j.layer,
      j.tileId,
      cfg.direction,
      sc.from,
      sc.to,
      sc.uvs,
      shade.colors,
      shade.flip,
      stretched,
    );
  }
  return copies;
};

const emitCulledSliceQuads4 = (
  j: AxisEmitJob,
  s: number,
  shade: ReturnType<typeof computeFaceShade>,
): number => {
  let emitted = 0;
  for (let v = 0; v < 4; v += 1) {
    for (let u = 0; u < 4; u += 1) {
      if (SLICE_MASK_SCRATCH[v * 4 + u] !== 1) continue;
      const [mw, mh] = greedySpan4(SLICE_MASK_SCRATCH, u, v);
      clearSpan4(u, v, mw, mh);
      emitted += emitGridRect4(j, s, u, v, mw, mh, shade);
    }
  }
  return emitted;
};

const sliceWindow = (cfg: CubeFaceFrame, run?: GridRunSpan) => {
  const len = run?.len ?? 1;
  if (!run || len <= 1) return { rAx: -1, shift: 0, s0: 0, s1: 4, mid: 0 };
  const cap = cfg.axes[0] === run.axis;
  const shift = cap && cfg.normalSign === 1 ? len - 1 : 0;
  const s0 = !cap ? 0 : cfg.normalSign === -1 ? 0 : 3;
  return { rAx: run.axis, shift, s0, s1: cap ? s0 + 1 : 4, mid: cap ? shift : Math.floor(len / 2) };
};

const emitGridAxisSlices = (
  ctx: CulledShapeContext,
  emitQuad: EmitCulledQuadFn,
  desc: BlockDescriptor,
  cached: CachedBlockState,
  cfg: CubeFaceFrame,
  pos: readonly [number, number, number],
  scratch: CulledShapeScratch,
  run?: GridRunSpan,
): number => {
  const { rAx, shift, s0, s1, mid } = sliceWindow(cfg, run);
  const [ox, oz] = [pos[0] + (rAx === 0 ? shift : 0), pos[2] + (rAx === 2 ? shift : 0)];
  const n = cfg.normal;
  readNeighborFaceMask(ctx, ox + n[0], pos[1] + n[1], oz + n[2], cfg);
  const job: AxisEmitJob = {
    ctx,
    emitQuad,
    cfg,
    origin: [ox, pos[1], oz],
    layer: desc.layer,
    tileId: tileForFace(desc, cfg.direction, cached, ctx.grid.auditProfile === 'tree'),
    scratch,
    run,
  };
  const [sx, sz] = [pos[0] + (rAx === 0 ? mid : 0), pos[2] + (rAx === 2 ? mid : 0)];
  const { grid, descriptors, lighting, maxY } = ctx;
  const emissive = desc.layer === 'emissive';
  let shade: ReturnType<typeof computeFaceShade> | null = null;
  let count = 0;
  for (let s = s0; s < s1; s += 1) {
    if (!fillSliceFaceMask4(cfg, s, SLICE_MASK_SCRATCH)) continue;
    shade ??= computeFaceShade(
      grid,
      descriptors,
      lighting,
      sx,
      pos[1],
      sz,
      cfg.direction,
      emissive,
      maxY,
      false,
      scratch.colors,
    );
    count += emitCulledSliceQuads4(job, s, shade);
  }
  return count;
};

/** Emits 4x4x4-culled faces for stairs and slabs (internal + neighbor + run merge). */
export const emitCulledGridShape = (
  ctx: CulledShapeContext,
  emitQuad: EmitCulledQuadFn,
  desc: BlockDescriptor,
  cached: CachedBlockState,
  x: number,
  y: number,
  z: number,
  scratch: CulledShapeScratch,
  run?: GridRunSpan,
): number => {
  fillVoxelGrid4(shapeBoxSpecs(desc, cached.parsed, cached.facing), SELF_OCC_SCRATCH);
  let count = 0;
  for (const cfg of GRID_SLICE_AXES) {
    count += emitGridAxisSlices(ctx, emitQuad, desc, cached, cfg, [x, y, z], scratch, run);
  }
  return count;
};

const GRID_STRIDES = [1, 16, 4] as const;

const occAt = (occ: Uint8Array, frame: CubeFaceFrame, s: number, u: number, v: number): number =>
  occ[
    s * GRID_STRIDES[frame.axes[0]] +
      u * GRID_STRIDES[frame.axes[1]] +
      v * GRID_STRIDES[frame.axes[2]]
  ]!;

const fillVoxelGrid4 = (specs: readonly LocalBoxSpec[], out: Uint8Array): void => {
  out.fill(0);
  for (const s of specs) {
    for (let y = s.from[1] >> 2; y < s.to[1] >> 2; y += 1)
      for (let z = s.from[2] >> 2; z < s.to[2] >> 2; z += 1)
        for (let x = s.from[0] >> 2; x < s.to[0] >> 2; x += 1) out[(y * 4 + z) * 4 + x] = 1;
  }
};

interface CulledShapeContext {
  readonly grid: StructureGrid;
  readonly descriptors: readonly BlockDescriptor[];
  readonly parsedStates: readonly CachedBlockState[];
  readonly lighting: StructureLightingField;
  readonly maxY: number;
}

interface CulledShapeScratch {
  readonly from: [number, number, number];
  readonly to: [number, number, number];
  readonly uvs: number[];
  readonly colors: number[];
}

interface GridRunSpan {
  readonly axis: 0 | 2;
  readonly len: number;
}
