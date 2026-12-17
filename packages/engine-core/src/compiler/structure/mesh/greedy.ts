import { consumeGreedyRectangle } from '../../../math/greedyRectangle';
import type { CompiledModel } from '../../../model/compiled';
import {
  CUBE_FACE_DIRECTIONS,
  CUBE_FACE_FRAMES,
  type CubeFaceDirection,
  type CubeFaceFrame,
} from '../../../model/scene';
import type { TextureAsset } from '../../../model/texture';
import { srgbChannelToLinear } from '../../../textures/colorSpace';
import { clamp01, compareText } from '@ashfox/internal-contracts';
import type {
  GableCellKey,
  StructureBakedMesh,
  StructureGrid,
  StructureLightingField,
  StructureLodLevels,
  StructurePropInstance,
} from '../contract';
import { emitInteriorBakedMeshes } from '../interior/mesh';
import { buildWindowCoverage } from '../interior/glazing';
import {
  cacheBlockState,
  faceUvOrigin,
  isPillarSideRotated,
  packGreedyMesh,
  packStructureBatches,
  structureTileTextureId,
  tileForBoxFace,
  tileForFace,
  tileMeanSrgb,
  writeQuadUv,
  writeQuadUvRotated,
  writeSpecBoxUv,
  type CachedBlockState,
} from './atlas';
import {
  BatchStore,
  computeFaceShade,
  createBatchDraft,
  FACE_BASIS,
  finalizeBatchDraft,
  isInsideEnclosedRoom,
  isNearEnclosedRoom,
  pushQuad,
  SHARED_FACE_SHADE,
  type BatchDraft,
  type MeshCtx,
  type MutableFaceShadeInfo,
  type NonFullScratch,
} from './lighting';
import {
  setVec3,
  shapeBoxSpecs,
  shapeRecipeRequirements,
  slabBoxSpec,
  type LocalBoxSpec,
} from './subvoxel';
import { CARDINALS, DIRS6, northForwardInstanceYaw, voxelAt } from '../spatial';
import {
  describeBlockState,
  isGlazedPane,
  isInteriorVoxelDescriptor,
  type BlockDescriptor,
  type BlockRenderLayer,
} from '../tiles';
import { emitStructureCrownBatch, emitStructureTreeWood } from '../tree/mesh';
import {
  emitArchitecturalTrims,
  resolveStructureTrimProfile,
  resolveTrimProfileAt,
} from '../trim/roof';
import type { StructureTrimOptions } from '../trim/profile';
import type { SurfaceCatalog } from '../../surface/surfaceLookup';

interface SliceDims {
  readonly axis: 0 | 1 | 2;
  readonly sliceLen: number;
  readonly uLen: number;
  readonly vLen: number;
}

const sliceDimsFor = (dir: CubeFaceDirection, w: number, maxY: number, d: number): SliceDims => {
  const [axis, u, v] = CUBE_FACE_FRAMES[dir].axes;
  const size = [w, maxY, d] as const;
  return { axis, sliceLen: size[axis], uLen: size[u], vLen: size[v] };
};

const shiftInstanceOriginY = (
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

const collectPropInstances = (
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

const GRID_SLICE_AXES = Object.freeze(
  CUBE_FACE_DIRECTIONS.map((dir) => CUBE_FACE_FRAMES[dir]).sort(
    (a, b) => axisPairOrder(a) - axisPairOrder(b) || a.normalSign - b.normalSign,
  ),
);

const SELF_OCC_SCRATCH = new Uint8Array(64);

const NB_OCC_SCRATCH = new Uint8Array(64);

const NB_FACE_SCRATCH = new Uint8Array(16);

const SLICE_MASK_SCRATCH = new Uint8Array(16);

interface TileTable {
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

interface SliceScratch {
  keys: Int32Array;
  meta: Uint32Array;
  colors: Float64Array;
}

const SLICE_SCRATCH: SliceScratch = {
  keys: new Int32Array(4096),
  meta: new Uint32Array(4096),
  colors: new Float64Array(4096 * 12),
};

const ensureSliceScratch = (area: number): SliceScratch => {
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

const buildTileTable = (ctx: MeshCtx): TileTable => {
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

const sliceRowStart = (axis: 0 | 1 | 2, s: number, v: number, w: number, d: number): number => {
  const [, , vAxis] = SLICE_AXES[axis]!;
  return s * voxelStride(axis, w, d) + v * voxelStride(vAxis, w, d);
};

const writeSpanColors = (dst: Float64Array, cellIdx: number, src: readonly number[]): void => {
  const base = cellIdx * 12;
  for (let i = 0; i < 12; i += 1) dst[base + i] = src[i]!;
};

// Each outer corner keeps the full-precision shade of its owning cell, even on reversed axes.
const copySpanColors = (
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

const writeSliceBounds = (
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

type ShapeLookup = (v: number, x: number, y: number, z: number) => readonly LocalBoxSpec[];

/** Shared box-face occlusion for detailed and simplified sub-block meshes. */
const isBoxBoundaryOccluded = (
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
const samePerpNeighbors = (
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

const emitBoxSpecFaces = (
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
const createShapeLookup = (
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

type P3 = readonly [number, number, number];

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
    catalog,
  );
  const packed = packTier(ctx, tileTextureCache);
  const crown = emitStructureCrownBatch(catalog, grid, light, horizon ? 2 : 1);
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
  },
): StructureLodLevels => {
  const descs = options?.descriptors ?? grid.states.map(describeBlockState);
  const states: CachedBlockState[] = grid.states.map(cacheBlockState);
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
      options?.tileTextureCache,
    ),
  };
};

const isFaceCulled = (
  g: GreedyState,
  ownIdx: number,
  ownDesc: BlockDescriptor,
  nx: number,
  ny: number,
  nz: number,
): boolean => {
  const size = g.ctx.grid.size;
  const w = size[0];
  const d = size[2];
  if (nx < 0 || nx >= w || ny < 0 || ny >= g.ctx.maxY || nz < 0 || nz >= d) return false;
  const nIdx = (ny * d + nz) * w + nx;
  const nv = g.ctx.grid.voxels[nIdx]!;
  if (nv <= 0 || g.ctx.grid.customTags[nIdx] !== null) return false;
  if (g.tiles.isOpaque[nv] === 1) return true;
  return ownDesc.material === 'glass' && nv === ownIdx;
};

interface GreedyState {
  readonly ctx: MeshCtx;
  readonly tiles: TileTable;
  readonly windowCoverage: ArrayLike<number> | undefined;
  readonly fullBatches: BatchStore;
  readonly repeatingKeys: Set<string>;
  readonly intFullBatches: BatchStore;
  readonly intRepeatingKeys: Set<string>;
  readonly intBatches: BatchStore;
  readonly scratch: NonFullScratch;
  readonly shadeScratch: MutableFaceShadeInfo;
}

const fillSliceCell = (
  g: GreedyState,
  dir: CubeFaceDirection,
  dirIdx: number,
  voxel: number,
  nxOff: number,
  nyOff: number,
  nzOff: number,
  x: number,
  y: number,
  z: number,
  cellIdx: number,
  slice: SliceScratch,
): boolean => {
  const { grid, descriptors, lighting, maxY } = g.ctx;
  const desc = descriptors[voxel]!;
  if (isFaceCulled(g, voxel, desc, x + nxOff, y + nyOff, z + nzOff)) return false;
  const tileIdx = g.tiles.stateDirTileIdx[voxel * 6 + dirIdx]!;
  const shade = computeFaceShade(
    grid,
    descriptors,
    lighting,
    x,
    y,
    z,
    dir,
    desc.layer === 'emissive',
    maxY,
    true,
    g.scratch.colors,
    g.shadeScratch,
  );
  const flipBit = shade.flip ? 1 : 0;
  // Match AO exactly and limit sky variation to 31/255 across the interpolated span.
  slice.keys[cellIdx] = (shade.aoCode << 3) | (shade.skyByte >>> 5);
  slice.meta[cellIdx] = (tileIdx << 1) | flipBit;
  writeSpanColors(slice.colors, cellIdx, g.scratch.colors);
  return true;
};

const fillSliceRow = (
  g: GreedyState,
  dir: CubeFaceDirection,
  dirIdx: number,
  s: number,
  v: number,
  dims: SliceDims,
  slice: SliceScratch,
): number => {
  const n = FACE_BASIS[dir].normal;
  const size = g.ctx.grid.size;
  const w = size[0];
  const axis = dims.axis;
  const voxels = g.ctx.grid.voxels;
  const customTags = g.ctx.grid.customTags;
  const isFull = g.tiles.isFull;
  const vStep = axis === 0 ? w : 1;
  let vIdx = sliceRowStart(axis, s, v, w, size[2]);
  const x0 = axis === 0 ? s : 0;
  const y = axis === 1 ? s : v;
  const z0 = axis === 2 ? s : axis === 0 ? 0 : v;
  const uX = axis === 0 ? 0 : 1;
  const uZ = axis === 0 ? 1 : 0;
  const rowBase = v * dims.uLen;
  let rowFaces = 0;
  for (let u = 0; u < dims.uLen; u += 1, vIdx += vStep) {
    const voxel = voxels[vIdx]!;
    if (
      voxel <= 0 ||
      isFull[voxel] === 0 ||
      g.ctx.descriptors[voxel]!.foliage ||
      customTags[vIdx] !== null
    )
      continue;
    const x = x0 + u * uX;
    const z = z0 + u * uZ;
    if (fillSliceCell(g, dir, dirIdx, voxel, n[0], n[1], n[2], x, y, z, rowBase + u, slice))
      rowFaces += 1;
  }
  return rowFaces;
};

const fillSliceMask = (
  g: GreedyState,
  dir: CubeFaceDirection,
  dirIdx: number,
  s: number,
  dims: SliceDims,
  slice: SliceScratch,
): number => {
  let rawFaces = 0;
  for (let v = 0; v < dims.vLen; v += 1) {
    rawFaces += fillSliceRow(g, dir, dirIdx, s, v, dims, slice);
  }
  return rawFaces;
};

const batchForTile = (g: GreedyState, tileIdx: number): BatchDraft => {
  let batch = g.tiles.batches[tileIdx];
  if (batch === undefined) {
    const store = g.tiles.isInterior[tileIdx] === 1 ? g.intFullBatches : g.fullBatches;
    batch = store.get(g.tiles.layers[tileIdx]!, g.tiles.tileIds[tileIdx]!);
    g.tiles.batches[tileIdx] = batch;
  }
  return batch;
};

const recordRepeatingKey = (g: GreedyState, tileIdx: number, mw: number, mh: number): void => {
  if (mw <= 1 && mh <= 1) return;
  const keys = g.tiles.isInterior[tileIdx] === 1 ? g.intRepeatingKeys : g.repeatingKeys;
  keys.add(g.tiles.repeatKeys[tileIdx]!);
};

const emitMergedSliceQuads = (
  g: GreedyState,
  dir: CubeFaceDirection,
  s: number,
  dims: SliceDims,
  slice: SliceScratch,
): number => {
  const hw = g.ctx.grid.size[0] / 2;
  const hd = g.ctx.grid.size[2] / 2;
  const uLen = dims.uLen;
  const vLen = dims.vLen;
  const keys = slice.keys;
  const meta = slice.meta;
  let merged = 0;
  for (let v = 0; v < vLen; v += 1) {
    const rowBase = v * uLen;
    for (let u = 0; u < uLen; u += 1) {
      const cellIdx = rowBase + u;
      const m = meta[cellIdx]!;
      if (m === 0) continue;
      const tileIdx = m >>> 1;
      const flip = (m & 1) === 1;
      const packedSpan = consumeGreedyRectangle(meta, uLen, cellIdx, uLen - u, vLen - v, keys);
      const mw = packedSpan >>> 16;
      const mh = packedSpan & 0xffff;
      copySpanColors(slice.colors, cellIdx, FACE_BASIS[dir], mw, mh, uLen, g.scratch.colors);
      writeSliceBounds(dims.axis, s, u, v, mw, mh, hw, hd, g.scratch.from, g.scratch.to);
      const writeUv = g.tiles.rotated[tileIdx] === 1 ? writeQuadUvRotated : writeQuadUv;
      writeUv(g.scratch.uvs, 0, 0, mw, mh);
      const batch = batchForTile(g, tileIdx);
      recordRepeatingKey(g, tileIdx, mw, mh);
      pushQuad(batch, dir, g.scratch.from, g.scratch.to, g.scratch.uvs, g.scratch.colors, flip);
      u += mw - 1;
      merged += 1;
    }
  }
  return merged;
};

const greedyMeshFullBlocks = (g: GreedyState) => {
  const w = g.ctx.grid.size[0];
  const d = g.ctx.grid.size[2];
  let rawFaces = 0;
  let mergedQuads = 0;
  for (let dirIdx = 0; dirIdx < 6; dirIdx += 1) {
    const dir = DIRS6[dirIdx]!;
    const dims = sliceDimsFor(dir, w, g.ctx.maxY, d);
    const slice = ensureSliceScratch(dims.uLen * dims.vLen);
    slice.meta.fill(0, 0, dims.uLen * dims.vLen);
    for (let s = 0; s < dims.sliceLen; s += 1) {
      const sliceRaw = fillSliceMask(g, dir, dirIdx, s, dims, slice);
      if (sliceRaw === 0) continue;
      rawFaces += sliceRaw;
      mergedQuads += emitMergedSliceQuads(g, dir, s, dims, slice);
    }
  }
  return { rawFaces, mergedQuads };
};

const scanGridShapeRun = (
  ctx: MeshCtx,
  visited: Uint8Array,
  v: number,
  desc: BlockDescriptor,
  cached: CachedBlockState,
  x: number,
  y: number,
  z: number,
) => {
  const axis: 0 | 2 =
    desc.shape === 'stair' && (cached.facing === 'east' || cached.facing === 'west') ? 2 : 0;
  const straight =
    desc.shape === 'slab' ||
    !cached.parsed.properties.shape ||
    cached.parsed.properties.shape === 'straight';
  if (!straight) return { axis, len: 1 };
  const [w, _h, d] = ctx.grid.size;
  const [limit, stride, stepX, stepZ] = axis === 0 ? [w - x, 1, 1, 0] : [d - z, w, 0, 1];
  const [cx, cz] = [axis === 0 ? 0 : 1, axis === 0 ? 1 : 0];
  const baseIdx = (y * d + z) * w + x;
  let len = 1;
  while (len < limit) {
    const nIdx = baseIdx + len * stride;
    if (visited[nIdx] !== 0 || ctx.grid.voxels[nIdx] !== v || ctx.grid.customTags[nIdx] !== null)
      break;
    if (!samePerpNeighbors(ctx, cx, cz, x, y, z, x + len * stepX, z + len * stepZ)) break;
    visited[nIdx] = 1;
    len += 1;
  }
  return { axis, len };
};

const emitSingleNonFullVoxel = (
  g: GreedyState,
  visited: Uint8Array,
  emitShellQuad: EmitCulledQuadFn,
  emitIntQuad: EmitCulledQuadFn,
  idx: number,
  v: number,
  desc: BlockDescriptor,
  boxesAt: ShapeLookup,
): number => {
  const { ctx, scratch } = g;
  const [w, _h, d] = ctx.grid.size;
  const [x, row] = [idx % w, (idx / w) | 0];
  const [z, y] = [row % d, (row / d) | 0];
  const cached = ctx.parsedStates[v]!;
  const interior = isInteriorVoxelDescriptor(desc);
  if (desc.shape === 'stair' || desc.shape === 'slab') {
    visited[idx] = 1;
    const run = scanGridShapeRun(ctx, visited, v, desc, cached, x, y, z);
    return emitCulledGridShape(
      ctx,
      interior ? emitIntQuad : emitShellQuad,
      desc,
      cached,
      x,
      y,
      z,
      scratch,
      run,
    );
  }
  if (g.windowCoverage?.[idx] === 1 && isGlazedPane(desc)) return 0;
  const targetBatches = interior ? g.intBatches : ctx.batches;
  let count = 0;
  for (const spec of boxesAt(v, x, y, z)) {
    count += emitBoxSpecFaces(ctx, boxesAt, targetBatches, desc, cached, spec, x, y, z, scratch);
  }
  return count;
};

const makeEmitQuad =
  (full: BatchStore, nonRep: BatchStore, repKeys: Set<string>): EmitCulledQuadFn =>
  (layer, tile, dir, from, to, uvs, cols, flip, stretch) => {
    const b = (stretch ? full : nonRep).get(layer, tile);
    if (stretch) repKeys.add(`${layer}:${b.textureId}`);
    pushQuad(b, dir, from, to, uvs, cols, flip);
  };

const emitNonFullBlocks = (
  g: GreedyState,
  baseProfile: ReturnType<typeof resolveStructureTrimProfile>,
): number => {
  const [w, _h, d] = g.ctx.grid.size;
  const boxesAt = createShapeLookup(g.ctx, baseProfile);
  const visited = new Uint8Array(g.ctx.maxY * d * w);
  const emitShellQuad = makeEmitQuad(g.fullBatches, g.ctx.batches, g.repeatingKeys);
  const emitIntQuad = makeEmitQuad(g.intFullBatches, g.intBatches, g.intRepeatingKeys);
  const { voxels, customTags } = g.ctx.grid;
  const total = g.ctx.maxY * d * w;
  let count = 0;
  for (let idx = 0; idx < total; idx += 1) {
    if (visited[idx] !== 0) continue;
    const v = voxels[idx]!;
    if (v <= 0 || g.tiles.isFull[v] === 1 || customTags[idx] !== null) continue;
    count += emitSingleNonFullVoxel(
      g,
      visited,
      emitShellQuad,
      emitIntQuad,
      idx,
      v,
      g.ctx.descriptors[v]!,
      boxesAt,
    );
  }
  return count;
};

const initGreedyState = (
  grid: StructureGrid,
  lighting: StructureLightingField,
  descriptors: readonly BlockDescriptor[],
  maxY: number,
): GreedyState => {
  const parsedStates: CachedBlockState[] = grid.states.map(cacheBlockState);
  const ctx: MeshCtx = {
    grid,
    descriptors,
    parsedStates,
    lighting,
    maxY,
    batches: new BatchStore(),
  };
  const colors = [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0];
  return {
    ctx,
    tiles: buildTileTable(ctx),
    windowCoverage: buildWindowCoverage(grid, maxY),
    fullBatches: new BatchStore(),
    repeatingKeys: new Set(),
    intFullBatches: new BatchStore(),
    intRepeatingKeys: new Set(),
    intBatches: new BatchStore(),
    scratch: { from: [0, 0, 0], to: [0, 0, 0], uvs: new Array(8), colors },
    shadeScratch: { aoCode: 0, flip: false, skyByte: 255, colors },
  };
};

export const buildStructureDraft = (
  grid: StructureGrid,
  lighting: StructureLightingField,
  customModels: Readonly<Record<string, CompiledModel>>,
  options?: StructureTrimOptions & {
    readonly cutawayY?: number;
    readonly descriptors?: readonly BlockDescriptor[];
    readonly tileTextureCache?: Map<string, TextureAsset>;
  },
) => {
  const maxY = Math.min(grid.size[1], options?.cutawayY ?? grid.size[1]);
  const descriptors = options?.descriptors ?? grid.states.map(describeBlockState);
  const g = initGreedyState(grid, lighting, descriptors, maxY);
  const baseProfile = resolveStructureTrimProfile(grid, options);
  const fullCounts = greedyMeshFullBlocks(g);
  const nonFullCount = emitNonFullBlocks(g, baseProfile);
  const treeWoodQuads = emitStructureTreeWood(grid, lighting, g.ctx.batches, 0, maxY, false);
  const articulatedGables = new Set<GableCellKey>();
  const trimCount = emitArchitecturalTrims(g.ctx, g.scratch, baseProfile, articulatedGables);
  const interiorInstances = shiftInstanceOriginY(
    emitInteriorBakedMeshes(grid, g.intBatches, customModels, maxY, lighting),
    grid.originY ?? 0,
  );

  return {
    g,
    instances: [...collectPropInstances(grid, customModels, maxY), ...interiorInstances],
    rawFaceCount: fullCounts.rawFaces + nonFullCount + treeWoodQuads,
    mergedQuadCount: fullCounts.mergedQuads + nonFullCount + treeWoodQuads,
    trimCount,
    ...(articulatedGables.size > 0 ? { articulatedGables: [...articulatedGables].sort() } : {}),
  };
};

export const buildStructureBakedMesh = (
  catalog: SurfaceCatalog,
  ...args: Parameters<typeof buildStructureDraft>
): StructureBakedMesh => {
  const { g, ...mesh } = buildStructureDraft(...args);
  const [grid, lighting, , options] = args;
  const packed = packGreedyMesh(catalog, g, grid, options?.tileTextureCache, options?.trimProfiles);
  const crown = emitStructureCrownBatch(
    catalog,
    grid,
    lighting,
    0,
    Math.min(grid.size[1], options?.cutawayY ?? grid.size[1]),
  );
  if (!crown.batch) return { ...mesh, ...packed };
  return {
    ...mesh,
    batches: [...packed.batches, crown.batch],
    textures: { ...packed.textures, ...crown.textures },
  };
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

type EmitCulledQuadFn = (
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
const emitCulledGridShape = (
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
