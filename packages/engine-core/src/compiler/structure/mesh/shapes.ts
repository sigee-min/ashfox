import {
  CUBE_FACE_DIRECTIONS,
  CUBE_FACE_FRAMES,
  type CubeFaceDirection,
  type CubeFaceFrame,
} from '../../../model/scene';
import { CARDINALS, OPPOSITE } from '../gridQuery';
import type { CardinalFacing } from '../../../project/structure/contract';
import type { ParsedBlockState } from '../../../project/structure/state';
import type { BlockDescriptor, BlockRenderLayer } from '../tiles/blocks';
import type { StructureGrid, StructureLightingField } from '../contract';
import { faceUvOrigin, tileForFace, writeQuadUv, type CachedBlockState } from './faceTexture';
import { computeFaceShade } from './lighting';
import {
  bedBoxes,
  campfireBoxes,
  doorBoxes,
  glassPaneBoxes,
  lanternBoxes,
  stairBoxes,
  tableBoxes,
  torchBoxes,
  trapdoorBoxes,
  vineBoxes,
} from './subvoxel';
import { rotateBox, type LocalBoxSpec } from './subvoxelBox';

// Preserve the historical slice emission order: canonical axis pairs, negative side first.
const axisPairOrder = (frame: CubeFaceFrame): number =>
  Math.min(frame.index, CUBE_FACE_FRAMES[frame.opposite].index);
const GRID_SLICE_AXES = Object.freeze(
  CUBE_FACE_DIRECTIONS.map((dir) => CUBE_FACE_FRAMES[dir]).sort(
    (a, b) => axisPairOrder(a) - axisPairOrder(b) || a.normalSign - b.normalSign,
  ),
);

const SELF_OCC_SCRATCH = new Uint8Array(64);
const NB_OCC_SCRATCH = new Uint8Array(64);
const NB_FACE_SCRATCH = new Uint8Array(16);
const SLICE_MASK_SCRATCH = new Uint8Array(16);

export const setVec3 = (out: [number, number, number], x: number, y: number, z: number): void => {
  out[0] = x;
  out[1] = y;
  out[2] = z;
};

const fenceBoxes = (props: Readonly<Record<string, string>>): readonly LocalBoxSpec[] => {
  const boxes: LocalBoxSpec[] = [{ from: [6, 0, 6], to: [10, 16, 10] }];
  for (const facing of CARDINALS) {
    if (props[facing] !== 'true') continue;
    boxes.push(armBox(facing, 1, 2, 6, 9, true), armBox(facing, 1, 2, 12, 15, true));
  }
  return boxes;
};

/** Arm of a cross post, half-width `armR`, from the cell edge to `inner` px from the centre. */
const armBox = (
  facing: CardinalFacing,
  armR: number,
  inner: number,
  y0: number,
  y1: number,
  skip: boolean,
): LocalBoxSpec => {
  const {
    axes: [axis],
    normalSign,
    opposite,
  } = CUBE_FACE_FRAMES[facing];
  const from: [number, number, number] = [8 - armR, y0, 8 - armR];
  const to: [number, number, number] = [8 + armR, y1, 8 + armR];
  from[axis] = normalSign > 0 ? 8 + inner : 0;
  to[axis] = normalSign > 0 ? 16 : 8 - inner;
  return skip ? { from, to, skipMask: CUBE_FACE_FRAMES[opposite].bit } : { from, to };
};

export const ironBarsBoxes = (props: Readonly<Record<string, string>>): readonly LocalBoxSpec[] => {
  const boxes: LocalBoxSpec[] = [{ from: [7, 0, 7], to: [9, 16, 9] }];
  for (const dir of CARDINALS)
    if (props[dir] === 'true') boxes.push(armBox(dir, 1, 1, 0, 16, true));
  return boxes;
};

const wallArmHeight = (prop: string | undefined): number =>
  prop === 'tall' ? 16 : prop === 'low' ? 14 : 0;

/** Minecraft wall: the 8px post when `up` is not false,
 * arms 6px wide reaching the centre, 14px high (`low`) or 16px (`tall`).
 */
const wallBoxes = (props: Readonly<Record<string, string>>): readonly LocalBoxSpec[] => {
  const post = props.up !== 'false';
  const boxes: LocalBoxSpec[] = post ? [{ from: [4, 0, 4], to: [12, 16, 12] }] : [];
  for (const dir of CARDINALS) {
    const h = wallArmHeight(props[dir]);
    if (h === 0) continue;
    boxes.push(
      armBox(dir, 3, post ? 4 : 0, 0, h, post || wallArmHeight(props[OPPOSITE[dir]]) >= h),
    );
  }
  return boxes;
};

const anvilBoxes = (facing: CardinalFacing): readonly LocalBoxSpec[] => [
  rotateBox({ from: [2, 0, 2], to: [14, 4, 14] }, facing),
  rotateBox({ from: [4, 4, 3], to: [12, 5, 13] }, facing),
  rotateBox({ from: [6, 5, 4], to: [10, 10, 12] }, facing),
  rotateBox({ from: [3, 10, 0], to: [13, 16, 16] }, facing),
];

const STATIC_SHAPES: Partial<Record<BlockDescriptor['shape'], readonly LocalBoxSpec[]>> = {
  carpet: [{ from: [0, 0, 0], to: [16, 1, 16] }],
  chain: [{ from: [6.5, 0, 6.5], to: [9.5, 16, 9.5] }],
  pot: [{ from: [5, 0, 5], to: [11, 6, 11] }],
};
// Bare and double slabs occupy the full cell; only explicit top/bottom states are half-height.
export const slabBoxSpec = (p: Readonly<Record<string, string>>): LocalBoxSpec => ({
  from: [0, p.type === 'top' ? 8 : 0, 0],
  to: [16, p.type === 'bottom' ? 8 : 16, 16],
});
type ShapeBuilder = (
  d: BlockDescriptor,
  p: ParsedBlockState,
  f: CardinalFacing,
  g: boolean,
  trimTile: string,
) => readonly LocalBoxSpec[];

interface ShapeRecipeRequirements {
  readonly needsTrim: boolean;
  readonly needsGlow: boolean;
}

const REQ_NONE: ShapeRecipeRequirements = Object.freeze({ needsTrim: false, needsGlow: false });
const REQ_TRIM: ShapeRecipeRequirements = Object.freeze({ needsTrim: true, needsGlow: false });
const REQ_TRIM_GLOW: ShapeRecipeRequirements = Object.freeze({ needsTrim: true, needsGlow: true });

interface ShapeRecipe {
  readonly requirements:
    ShapeRecipeRequirements | ((d: BlockDescriptor) => ShapeRecipeRequirements);
  readonly build: ShapeBuilder;
}

const recipe = (
  build: ShapeBuilder,
  requirements: ShapeRecipe['requirements'] = REQ_NONE,
): ShapeRecipe => ({ requirements, build });

const DYNAMIC_SHAPES: Partial<Record<BlockDescriptor['shape'], ShapeRecipe>> = {
  stair: recipe((_d, p, f) => stairBoxes(p.properties, f)),
  slab: recipe((_d, p) => [slabBoxSpec(p.properties)]),
  fence: recipe((_d, p) => fenceBoxes(p.properties)),
  wall: recipe((_d, p) => wallBoxes(p.properties)),
  pane: recipe(
    (d, p, _f, glow, t) => (d.glazed ? glassPaneBoxes(p, glow, t) : ironBarsBoxes(p.properties)),
    (d) => (d.glazed ? REQ_TRIM_GLOW : REQ_NONE),
  ),
  vine: recipe((_d, p) => vineBoxes(p.properties)),
  door: recipe((d, p, f, _g, t) => doorBoxes(d, p.properties, f, t), REQ_TRIM),
  lantern: recipe((_d, p) => lanternBoxes(p.properties)),
  torch: recipe((_d, p, f) => torchBoxes(p.name, f)),
  campfire: recipe(() => campfireBoxes()),
  bed: recipe((_d, p, f, _g, t) => bedBoxes(p.properties, f, t), REQ_TRIM),
  anvil: recipe((_d, _p, f) => anvilBoxes(f)),
  table: recipe((_d, _p, _f, _g, t) => tableBoxes(t), REQ_TRIM),
  chest: recipe((_d, _p, f) => [
    { from: [1, 0, 1], to: [15, 14, 15] },
    rotateBox({ from: [7, 7, 0], to: [9, 11, 1] }, f),
  ]),
  ladder: recipe((_d, _p, f) => [rotateBox({ from: [0, 0, 14], to: [16, 16, 16] }, f)]),
  trapdoor: recipe((_d, p, f) => trapdoorBoxes(p.properties, f)),
};

const missingShape = (shape: BlockDescriptor['shape']): never => {
  throw new Error(`Block shape "${shape}" has no sub-block box builder.`);
};

/** Declares which per-voxel context lookups a shape recipe consumes. */
export const shapeRecipeRequirements = (desc: BlockDescriptor): ShapeRecipeRequirements => {
  if (STATIC_SHAPES[desc.shape]) return REQ_NONE;
  const entry = DYNAMIC_SHAPES[desc.shape];
  if (!entry) return missingShape(desc.shape);
  return typeof entry.requirements === 'function' ? entry.requirements(desc) : entry.requirements;
};

/** Emits geometry from block state properties; connection directions are resolved by the solver. */
export const shapeBoxSpecs = (
  desc: BlockDescriptor,
  parsed: ParsedBlockState,
  facing: CardinalFacing,
  interiorGlow = false,
  trimTile = '',
): readonly LocalBoxSpec[] =>
  STATIC_SHAPES[desc.shape] ??
  DYNAMIC_SHAPES[desc.shape]?.build(desc, parsed, facing, interiorGlow, trimTile) ??
  missingShape(desc.shape);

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
  const nv = ctx.grid.voxels[idx]!;
  const ndesc = nv > 0 && ctx.grid.customTags[idx] === null ? ctx.descriptors[nv]! : null;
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
    tileId: tileForFace(desc, cfg.direction, cached),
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
