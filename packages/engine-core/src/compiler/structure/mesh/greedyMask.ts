import { shapeBoxSpecs, shapeRecipeRequirements } from './subvoxel';
import { type BatchDraft, BatchStore, type MeshCtx, type NonFullScratch, pushQuad } from './batch';
import { structureTileTextureId } from './atlasSheet';
import { type LocalBoxSpec, setVec3 } from './shapes';
import { computeFaceShade, SHARED_FACE_SHADE } from './lightBake';
import { resolveTrimProfileAt } from '../trim/context';
import type { CompiledModel } from '../../../model/compiled';
import {
  CUBE_FACE_DIRECTIONS,
  CUBE_FACE_FRAMES,
  type CubeFaceDirection,
  type CubeFaceFrame,
} from '../../../model/scene';
import type { StructureGrid, StructurePropInstance } from '../contract';
import {
  isPillarSideRotated,
  tileForBoxFace,
  tileForFace,
  writeSpecBoxUv,
  type CachedBlockState,
} from './atlasTiles';
import { isNearEnclosedRoom } from './lighting';
import { DIRS6, northForwardInstanceYaw, voxelAt } from '../spatial';
import { isInteriorVoxelDescriptor, type BlockDescriptor, type BlockRenderLayer } from '../tiles';
import { resolveStructureTrimProfile } from '../trim/gableTruss';

export interface SliceDims {
  readonly axis: 0 | 1 | 2;
  readonly sliceLen: number;
  readonly uLen: number;
  readonly vLen: number;
}

export const sliceDimsFor = (
  dir: CubeFaceDirection,
  w: number,
  maxY: number,
  d: number,
): SliceDims => {
  const [axis, u, v] = CUBE_FACE_FRAMES[dir].axes;
  const size = [w, maxY, d] as const;
  return { axis, sliceLen: size[axis], uLen: size[u], vLen: size[v] };
};

export const shiftInstanceOriginY = (
  instances: readonly StructurePropInstance[],
  originY: number,
): readonly StructurePropInstance[] =>
  originY === 0
    ? instances
    : instances.map((inst) => ({
        ...inst,
        translation: [
          inst.translation[0],
          inst.translation[1] + originY,
          inst.translation[2],
        ] as const,
      }));

export const collectPropInstances = (
  grid: StructureGrid,
  customModels: Readonly<Record<string, CompiledModel>>,
  maxY: number,
): readonly StructurePropInstance[] => {
  const [w, _h, d] = grid.size;
  const originY = grid.originY ?? 0;
  return grid.customPlacements
    .filter((cp) => cp.y < maxY && Boolean(customModels[cp.assetAlias]))
    .map((cp) => ({
      assetKey: cp.assetAlias,
      translation: [cp.x - w / 2 + 0.5, cp.y + originY, cp.z - d / 2 + 0.5] as const,
      rotation: northForwardInstanceYaw(cp.facing),
    }));
};

const axisPairOrder = (frame: CubeFaceFrame): number =>
  Math.min(frame.index, CUBE_FACE_FRAMES[frame.opposite].index);

export const GRID_SLICE_AXES = Object.freeze(
  CUBE_FACE_DIRECTIONS.map((dir) => CUBE_FACE_FRAMES[dir]).sort(
    (a, b) => axisPairOrder(a) - axisPairOrder(b) || a.normalSign - b.normalSign,
  ),
);

export const SELF_OCC_SCRATCH = new Uint8Array(64);

export const NB_OCC_SCRATCH = new Uint8Array(64);

export const NB_FACE_SCRATCH = new Uint8Array(16);

export const SLICE_MASK_SCRATCH = new Uint8Array(16);

export interface TileTable {
  readonly stateDirTileIdx: Int32Array;
  readonly isFull: Uint8Array;
  readonly isOpaque: Uint8Array;
  readonly layers: BlockRenderLayer[];
  readonly tileIds: string[];
  readonly repeatKeys: string[];
  /** 1 where the tile turns a quarter (horizontal pillar sides). */
  readonly rotated: number[];
  /** 1 where the block belongs to the interior overlay (furniture, interior lights, etc.). */
  readonly isInterior: number[];
  readonly batches: (BatchDraft | undefined)[];
}

export interface SliceScratch {
  keys: Int32Array;
  meta: Uint32Array;
  colors: Float64Array;
}

const SLICE_SCRATCH: SliceScratch = {
  keys: new Int32Array(4096),
  meta: new Uint32Array(4096),
  colors: new Float64Array(4096 * 12),
};

export const ensureSliceScratch = (area: number): SliceScratch => {
  if (area > SLICE_SCRATCH.keys.length) {
    let cap = SLICE_SCRATCH.keys.length;
    while (cap < area) cap *= 2;
    SLICE_SCRATCH.keys = new Int32Array(cap);
    SLICE_SCRATCH.meta = new Uint32Array(cap);
    SLICE_SCRATCH.colors = new Float64Array(cap * 12);
  }
  return SLICE_SCRATCH;
};

const registerTileSlot = (
  byKey: Map<string, number>,
  desc: BlockDescriptor,
  dir: CubeFaceDirection,
  cached: CachedBlockState,
  interior: 0 | 1,
  continuousBark: boolean,
  tileIds: string[],
  layers: BlockRenderLayer[],
  repeatKeys: string[],
  rotated: number[],
  isInterior: number[],
): number => {
  const tileId = tileForFace(desc, dir, cached, continuousBark);
  const key = `${desc.layer}:${structureTileTextureId(desc.layer, tileId)}`;
  const rot = isPillarSideRotated(desc, dir, cached.axis) ? 1 : 0;
  const slotKey = `${key}${rot ? ':r' : ''}${interior ? ':i' : ''}`;
  const existing = byKey.get(slotKey);
  if (existing !== undefined) return existing;
  const tileIdx = layers.length;
  byKey.set(slotKey, tileIdx);
  layers.push(desc.layer);
  tileIds.push(tileId);
  repeatKeys.push(key);
  rotated.push(rot);
  isInterior.push(interior);
  return tileIdx;
};

export const buildTileTable = (ctx: MeshCtx): TileTable => {
  const count = ctx.grid.states.length;
  const stateDirTileIdx = new Int32Array(count * DIRS6.length);
  const isFull = new Uint8Array(count);
  const isOpaque = new Uint8Array(count);
  const byKey = new Map<string, number>();
  const layers: BlockRenderLayer[] = ['opaque'];
  const tileIds: string[] = [''];
  const repeatKeys: string[] = [''];
  const rotated: number[] = [0];
  const isInterior: number[] = [0];
  const continuousBark = ctx.grid.auditProfile === 'tree';
  for (let v = 1; v < count; v += 1) {
    const desc = ctx.descriptors[v]!;
    if (desc.solidOpaque) isOpaque[v] = 1;
    if (desc.shape !== 'full') continue;
    isFull[v] = 1;
    const cached = ctx.parsedStates[v]!;
    const interior: 0 | 1 = isInteriorVoxelDescriptor(desc) ? 1 : 0;
    for (let d = 0; d < DIRS6.length; d += 1) {
      stateDirTileIdx[v * DIRS6.length + d] = registerTileSlot(
        byKey,
        desc,
        DIRS6[d]!,
        cached,
        interior,
        continuousBark,
        tileIds,
        layers,
        repeatKeys,
        rotated,
        isInterior,
      );
    }
  }
  return {
    stateDirTileIdx,
    isFull,
    isOpaque,
    layers,
    tileIds,
    repeatKeys,
    rotated,
    isInterior,
    batches: new Array<BatchDraft | undefined>(layers.length),
  };
};

// Unsigned slice coordinates are shared by opposite faces; project once by normal axis.
const SLICE_AXES = Object.freeze(
  DIRS6.map((dir) => CUBE_FACE_FRAMES[dir])
    .filter((frame) => frame.normalSign > 0)
    .sort((a, b) => a.axes[0] - b.axes[0])
    .map((frame) => frame.axes),
);

const voxelStride = (axis: 0 | 1 | 2, w: number, d: number): number =>
  axis === 0 ? 1 : axis === 1 ? w * d : w;

export const sliceRowStart = (
  axis: 0 | 1 | 2,
  s: number,
  v: number,
  w: number,
  d: number,
): number => {
  const [, , vAxis] = SLICE_AXES[axis]!;
  return s * voxelStride(axis, w, d) + v * voxelStride(vAxis, w, d);
};

export const writeSpanColors = (
  dst: Float64Array,
  cellIdx: number,
  src: readonly number[],
): void => {
  const base = cellIdx * 12;
  for (let i = 0; i < 12; i += 1) dst[base + i] = src[i]!;
};

// Each outer corner keeps the full-precision shade of its owning cell, even on reversed axes.
export const copySpanColors = (
  src: Float64Array,
  cellIdx: number,
  { axes: [, u, v], corners }: CubeFaceFrame,
  width: number,
  height: number,
  stride: number,
  dst: number[],
): void => {
  for (let i = 0; i < 12; i += 3) {
    const col = corners[i + u]! * (width - 1);
    const row = corners[i + v]! * (height - 1);
    const base = (cellIdx + col + row * stride) * 12 + i;
    dst[i] = src[base]!;
    dst[i + 1] = src[base + 1]!;
    dst[i + 2] = src[base + 2]!;
  }
};

const axisOffset = (axis: 0 | 1 | 2, hw: number, hd: number): number =>
  axis === 0 ? hw : axis === 2 ? hd : 0;

export const writeSliceBounds = (
  axis: 0 | 1 | 2,
  s: number,
  u: number,
  v: number,
  mw: number,
  mh: number,
  hw: number,
  hd: number,
  from: [number, number, number],
  to: [number, number, number],
): void => {
  const [, uAxis, vAxis] = SLICE_AXES[axis]!;
  const no = axisOffset(axis, hw, hd);
  const uo = axisOffset(uAxis, hw, hd);
  const vo = axisOffset(vAxis, hw, hd);
  from[axis] = s - no;
  from[uAxis] = u - uo;
  from[vAxis] = v - vo;
  to[axis] = s + 1 - no;
  to[uAxis] = u + mw - uo;
  to[vAxis] = v + mh - vo;
};

const stopsInRange = (
  boxes: readonly LocalBoxSpec[],
  axis: 0 | 1 | 2,
  lo: number,
  hi: number,
): number[] => {
  const stops = [lo, hi];
  for (const b of boxes) {
    if (b.from[axis] > lo && b.from[axis] < hi) stops.push(b.from[axis]);
    if (b.to[axis] > lo && b.to[axis] < hi) stops.push(b.to[axis]);
  }
  stops.sort((a, b) => a - b);
  return stops.filter((v, i) => i === 0 || v !== stops[i - 1]);
};

const isRectCoveredByBoxes = (
  boxes: readonly LocalBoxSpec[],
  uAxis: 0 | 1 | 2,
  vAxis: 0 | 1 | 2,
  u0: number,
  u1: number,
  v0: number,
  v1: number,
): boolean => {
  if (boxes.length === 0) return false;
  if (
    boxes.some(
      (b) => b.from[uAxis] <= u0 && b.to[uAxis] >= u1 && b.from[vAxis] <= v0 && b.to[vAxis] >= v1,
    )
  ) {
    return true;
  }
  const us = stopsInRange(boxes, uAxis, u0, u1);
  const vs = stopsInRange(boxes, vAxis, v0, v1);
  for (let i = 1; i < us.length; i += 1) {
    const [cu0, cu1] = [us[i - 1]!, us[i]!];
    for (let j = 1; j < vs.length; j += 1) {
      const [cv0, cv1] = [vs[j - 1]!, vs[j]!];
      if (
        !boxes.some(
          (b) =>
            b.from[uAxis] <= cu0 &&
            b.to[uAxis] >= cu1 &&
            b.from[vAxis] <= cv0 &&
            b.to[vAxis] >= cv1,
        )
      ) {
        return false;
      }
    }
  }
  return true;
};

const isFaceCoveredByNeighbor = (
  boxes: readonly LocalBoxSpec[],
  spec: LocalBoxSpec,
  frame: CubeFaceFrame,
): boolean => {
  const [axis, uAxis, vAxis] = frame.axes;
  const [u0, u1, v0, v1] = [spec.from[uAxis], spec.to[uAxis], spec.from[vAxis], spec.to[vAxis]];
  const opposing = boxes.filter(
    (b) =>
      (frame.normalSign > 0
        ? b.from[axis] <= 0 && b.to[axis] > 0
        : b.to[axis] >= 16 && b.from[axis] < 16) &&
      b.from[uAxis] < u1 &&
      b.to[uAxis] > u0 &&
      b.from[vAxis] < v1 &&
      b.to[vAxis] > v0,
  );
  return isRectCoveredByBoxes(opposing, uAxis, vAxis, u0, u1, v0, v1);
};

export type ShapeLookup = (v: number, x: number, y: number, z: number) => readonly LocalBoxSpec[];

/** Shared box-face occlusion for detailed and simplified sub-block meshes. */
export const isBoxBoundaryOccluded = (
  grid: StructureGrid,
  descriptors: readonly BlockDescriptor[],
  maxY: number,
  shape: BlockDescriptor['shape'],
  boxesAt: ShapeLookup | null,
  spec: LocalBoxSpec,
  x: number,
  y: number,
  z: number,
  dirIdx: number,
): boolean => {
  const frame = CUBE_FACE_FRAMES[DIRS6[dirIdx]!];
  if (((spec.skipMask ?? 0) & frame.bit) !== 0) return true;
  const axis = frame.axes[0];
  if (frame.normalSign > 0 ? spec.to[axis] < 16 : spec.from[axis] > 0) return false;
  const n = frame.normal;
  const nx = x + n[0];
  const ny = y + n[1];
  const nz = z + n[2];
  if (ny >= maxY) return false;
  const nv = voxelAt(grid, nx, ny, nz);
  if (nv <= 0) return false;
  const [w, , d] = grid.size;
  if (grid.customTags[(ny * d + nz) * w + nx] !== null) return false;
  const ndesc = descriptors[nv]!;
  if (ndesc.solidOpaque) return true;
  return (
    boxesAt !== null &&
    (shape === 'pane' || shape === 'door') &&
    ndesc.shape === shape &&
    isFaceCoveredByNeighbor(boxesAt(nv, nx, ny, nz), spec, frame)
  );
};

const safeOcclusionKey = (ctx: MeshCtx, x: number, y: number, z: number): number => {
  if (y >= ctx.maxY) return -1;
  const v = voxelAt(ctx.grid, x, y, z);
  if (v <= 0) return v;
  const s = ctx.grid.size;
  if (ctx.grid.customTags[(y * s[2] + z) * s[0] + x] !== null) return -2;
  return ctx.descriptors[v]!.solidOpaque ? -99 : v;
};

/** Identical perpendicular occlusion inputs permit reusing one cell's mask, not stretching it. */
export const samePerpNeighbors = (
  ctx: MeshCtx,
  cx: number,
  cz: number,
  x0: number,
  y: number,
  z0: number,
  nx: number,
  nz: number,
): boolean =>
  safeOcclusionKey(ctx, x0, y + 1, z0) === safeOcclusionKey(ctx, nx, y + 1, nz) &&
  safeOcclusionKey(ctx, x0, y - 1, z0) === safeOcclusionKey(ctx, nx, y - 1, nz) &&
  safeOcclusionKey(ctx, x0 + cx, y, z0 + cz) === safeOcclusionKey(ctx, nx + cx, y, nz + cz) &&
  safeOcclusionKey(ctx, x0 - cx, y, z0 - cz) === safeOcclusionKey(ctx, nx - cx, y, nz - cz);

export const emitBoxSpecFaces = (
  ctx: MeshCtx,
  boxesAt: ShapeLookup,
  targetBatches: BatchStore,
  desc: BlockDescriptor,
  cached: CachedBlockState,
  spec: LocalBoxSpec,
  x: number,
  y: number,
  z: number,
  scratch: NonFullScratch,
): number => {
  const [w, , d] = ctx.grid.size;
  const { from, to } = spec;
  setVec3(scratch.from, x + from[0] / 16 - w / 2, y + from[1] / 16, z + from[2] / 16 - d / 2);
  setVec3(scratch.to, x + to[0] / 16 - w / 2, y + to[1] / 16, z + to[2] / 16 - d / 2);
  const layer: BlockRenderLayer = spec.layer ?? (spec.emissive ? 'emissive' : desc.layer);
  const { grid, descriptors, lighting, maxY } = ctx;
  let count = 0;
  for (let i = 0; i < DIRS6.length; i += 1) {
    const dir = DIRS6[i]!;
    if (isBoxBoundaryOccluded(grid, descriptors, maxY, desc.shape, boxesAt, spec, x, y, z, i))
      continue;
    const tileId = tileForBoxFace(desc, spec, dir, cached, grid.auditProfile === 'tree');
    const shade = computeFaceShade(
      grid,
      descriptors,
      lighting,
      x,
      y,
      z,
      dir,
      layer === 'emissive',
      maxY,
      false,
      scratch.colors,
      SHARED_FACE_SHADE,
    );
    writeSpecBoxUv(dir, spec, scratch.uvs);
    pushQuad(
      targetBatches.get(layer, tileId),
      dir,
      scratch.from,
      scratch.to,
      scratch.uvs,
      shade.colors,
      shade.flip,
    );
    count += 1;
  }
  return count;
};

// A palette index fixes the descriptor, solved connections and facing for this mesh.
// Keep the two glow states separate so trim tile strings need no composite key.
export const createShapeLookup = (
  { grid, descriptors, parsedStates }: Pick<MeshCtx, 'grid' | 'descriptors' | 'parsedStates'>,
  baseProfile: ReturnType<typeof resolveStructureTrimProfile>,
): ShapeLookup => {
  type Variants = Map<string, ReturnType<ShapeLookup>>;
  const lit: Variants[] = [],
    unlit: Variants[] = [];
  return (v, x, y, z) => {
    const desc = descriptors[v]!;
    const req = shapeRecipeRequirements(desc);
    const glow = req.needsGlow && isNearEnclosedRoom(grid, x, y, z);
    const trim = req.needsTrim ? resolveTrimProfileAt(grid, x, y, z, baseProfile).mullionTile : '';
    const palette = glow ? lit : unlit;
    const variants = (palette[v] ??= new Map<string, ReturnType<ShapeLookup>>());
    const hit = variants.get(trim);
    if (hit) return hit;
    const { parsed, facing } = parsedStates[v]!;
    const boxes = shapeBoxSpecs(desc, parsed, facing, glow, trim);
    variants.set(trim, boxes);
    return boxes;
  };
};

export type P3 = readonly [number, number, number];
