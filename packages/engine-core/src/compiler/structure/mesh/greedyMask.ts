import { readCell } from '../bricks';
import { shapeBoxSpecs, shapeRecipeRequirements } from './subvoxel';
import { type BatchDraft, BatchStore, type MeshCtx, type NonFullScratch, pushQuad } from './batch';
import { structureTileTextureId } from './atlasSheet';
import { exposedBoxFaces, type LocalBoxSpec, setVec3 } from './shapes';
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
import { emissionEmitsPointLight } from '../../../project/program/syntax/emission';
import { cellLightId, isNearEnclosedRoom } from './lighting';
import { DIRS6, nativeVoxelAt, northForwardInstanceYaw } from '../spatial';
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
      collision: grid.states[readCell(grid.voxels, (cp.y * d + cp.z) * w + cp.x)]!.mountCollision,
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
  rowMinU: Int32Array;
  rowMaxU: Int32Array;
  rowBits: Uint32Array;
  minV: number;
  maxV: number;
  wordsPerRow: number;
}

export const sliceScratch = (uLen: number, vLen: number): SliceScratch => {
  const area = uLen * vLen,
    wordsPerRow = (uLen + 31) >>> 5;
  return {
    keys: new Int32Array(area),
    meta: new Uint32Array(area),
    colors: new Float64Array(area * 12),
    rowMinU: new Int32Array(vLen),
    rowMaxU: new Int32Array(vLen),
    rowBits: new Uint32Array(vLen * wordsPerRow),
    minV: 0,
    maxV: -1,
    wordsPerRow,
  };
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
    if (desc.shape !== 'full') continue;
    if (desc.solidOpaque) isOpaque[v] = 1;
    isFull[v] = 1;
    const cached = ctx.parsedStates[v]!;
    const interior: 0 | 1 = isInteriorVoxelDescriptor(desc) ? 1 : 0;
    for (let d = 0; d < DIRS6.length; d += 1) {
      const dir = DIRS6[d]!;
      const tileId = tileForFace(desc, dir, cached, continuousBark);
      const key = `${desc.layer}:${structureTileTextureId(desc.layer, tileId)}`;
      const rot = isPillarSideRotated(desc, dir, cached.axis) ? 1 : 0;
      const slotKey = `${key}${rot ? ':r' : ''}${interior ? ':i' : ''}`;
      let tileIdx = byKey.get(slotKey);
      if (tileIdx === undefined) {
        tileIdx = layers.length;
        byKey.set(slotKey, tileIdx);
        layers.push(desc.layer);
        tileIds.push(tileId);
        repeatKeys.push(key);
        rotated.push(rot);
        isInterior.push(interior);
      }
      stateDirTileIdx[v * DIRS6.length + d] = tileIdx;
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

type ShapeLookup = (v: number, x: number, y: number, z: number) => readonly LocalBoxSpec[];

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
  const covers = (cu0: number, cu1: number, cv0: number, cv1: number) =>
    boxes.some(
      (b) =>
        b.from[uAxis] <= cu0 && b.to[uAxis] >= cu1 && b.from[vAxis] <= cv0 && b.to[vAxis] >= cv1,
    );
  if (covers(u0, u1, v0, v1)) return true;
  const us = stopsInRange(boxes, uAxis, u0, u1);
  const vs = stopsInRange(boxes, vAxis, v0, v1);
  for (let i = 1; i < us.length; i += 1) {
    for (let j = 1; j < vs.length; j += 1) {
      if (!covers(us[i - 1]!, us[i]!, vs[j - 1]!, vs[j]!)) return false;
    }
  }
  return true;
};

export const isOpaqueCube = (desc: BlockDescriptor) => desc.shape === 'full' && desc.solidOpaque;

/** The face whose tile a full block shows. Under an opaque cube a capped side has no overhang. */
export const shownFace = (
  grid: StructureGrid,
  descriptors: readonly (BlockDescriptor | undefined)[],
  voxel: number,
  dirIdx: number,
  x: number,
  y: number,
  z: number,
): number => {
  if (!descriptors[voxel]?.capped || CUBE_FACE_FRAMES[DIRS6[dirIdx]!].axes[0] === 1) return dirIdx;
  const above = descriptors[nativeVoxelAt(grid, x, y + 1, z)];
  return above && isOpaqueCube(above) ? DIRS6.indexOf('down') : dirIdx;
};

/** Shared box-face occlusion for detailed and simplified sub-block meshes. */
export const isBoxBoundaryOccluded = (
  grid: StructureGrid,
  descriptors: readonly (BlockDescriptor | undefined)[],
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
  const [axis, uAxis, vAxis] = frame.axes;
  if (frame.normalSign > 0 ? spec.to[axis] < 16 : spec.from[axis] > 0) return false;
  const [nx, ny, nz] = [x + frame.normal[0], y + frame.normal[1], z + frame.normal[2]];
  if (ny >= maxY) return false;
  const nv = nativeVoxelAt(grid, nx, ny, nz);
  const ndesc = nv > 0 ? descriptors[nv] : undefined;
  if (!ndesc) return false;
  if (isOpaqueCube(ndesc)) return true;
  if (
    boxesAt === null ||
    (shape !== 'pane' && shape !== 'door' && shape !== 'boxes') ||
    ndesc.shape !== shape
  )
    return false;
  const [u0, u1, v0, v1] = [spec.from[uAxis], spec.to[uAxis], spec.from[vAxis], spec.to[vAxis]];
  const opposing = boxesAt(nv, nx, ny, nz).filter(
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

/** A uniform face mask, or the state whose boxes define a partial mask. */
export const neighborMaskKey = (
  ctx: MeshCtx,
  x: number,
  y: number,
  z: number,
): boolean | number => {
  if (y >= ctx.maxY) return false;
  const v = nativeVoxelAt(ctx.grid, x, y, z);
  if (v <= 0) return false;
  const desc = ctx.descriptors[v]!;
  return desc.shape === 'slab' || desc.shape === 'stair' ? v : isOpaqueCube(desc);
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
  neighborMaskKey(ctx, x0, y + 1, z0) === neighborMaskKey(ctx, nx, y + 1, nz) &&
  neighborMaskKey(ctx, x0, y - 1, z0) === neighborMaskKey(ctx, nx, y - 1, nz) &&
  neighborMaskKey(ctx, x0 + cx, y, z0 + cz) === neighborMaskKey(ctx, nx + cx, y, nz + cz) &&
  neighborMaskKey(ctx, x0 - cx, y, z0 - cz) === neighborMaskKey(ctx, nx - cx, y, nz - cz);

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
      desc.shape === 'door' || desc.shape === 'trapdoor'
        ? { panel: true as const }
        : (layer === 'emissive' || spec.exclude) && emissionEmitsPointLight(desc.emissive)
          ? cellLightId(x, y, z)
          : true,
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
): { boxesAt: ShapeLookup; facesAt: ShapeLookup } => {
  type Variants = Map<string, { boxes: readonly LocalBoxSpec[]; faces?: readonly LocalBoxSpec[] }>;
  const lit: Variants[] = [],
    unlit: Variants[] = [];
  const lookup = (v: number, x: number, y: number, z: number) => {
    const desc = descriptors[v]!;
    const req = shapeRecipeRequirements(desc);
    const glow = req.needsGlow && isNearEnclosedRoom(grid, x, y, z);
    const trim = req.needsTrim ? resolveTrimProfileAt(grid, x, y, z, baseProfile).mullion_tile : '';
    const palette = glow ? lit : unlit;
    const variants = (palette[v] ??= new Map());
    const hit = variants.get(trim);
    if (hit) return hit;
    const { parsed, facing } = parsedStates[v]!;
    const boxes = shapeBoxSpecs(desc, parsed, facing, glow, trim);
    const variant = { boxes, faces: desc.shape === 'boxes' ? undefined : boxes };
    variants.set(trim, variant);
    return variant;
  };
  return {
    boxesAt: (v, x, y, z) => lookup(v, x, y, z).boxes,
    facesAt: (v, x, y, z) => {
      const variant = lookup(v, x, y, z);
      return (variant.faces ??= exposedBoxFaces(variant.boxes));
    },
  };
};

export type P3 = readonly [number, number, number];
