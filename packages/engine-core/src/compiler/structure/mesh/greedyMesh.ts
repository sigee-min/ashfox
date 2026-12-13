import type { SurfaceCatalog } from '../../surface/surfaceLookup';
import { consumeGreedyRectangle } from '../../../math/greedyRectangle';
import type { CompiledModel } from '../../../model/compiled';
import type { TextureAsset } from '../../../model/texture';
import type { CubeFaceDirection } from '../../../model/scene';
import { packStructureBatches } from './atlas';
import {
  BatchStore,
  collectPropInstances,
  pushQuad,
  shiftInstanceOriginY,
  sliceDimsFor,
  type BatchDraft,
  type MeshCtx,
  type NonFullScratch,
  type SliceDims,
} from './batch';
import {
  describeBlockState,
  isGlazedPane,
  isInteriorVoxelDescriptor,
  type BlockDescriptor,
} from '../tiles/blocks';
import type {
  GableCellKey,
  StructureBakedMesh,
  StructureGrid,
  StructureLightingField,
} from '../contract';
import {
  buildTileTable,
  copySpanColors,
  emitBoxSpecFaces,
  ensureSliceScratch,
  maskTintKey,
  samePerpNeighbors,
  sliceRowStart,
  writeSliceBounds,
  writeSpanColors,
  type ShapeLookup,
  type SliceScratch,
  type TileTable,
} from './greedyMask';
import { computeFaceShade, FACE_BASIS, type MutableFaceShadeInfo } from './lighting';
import {
  cacheBlockState,
  writeQuadUv,
  writeQuadUvRotated,
  type CachedBlockState,
} from './faceTexture';
import {
  emitCulledGridShape,
  shapeBoxSpecs,
  shapeRecipeRequirements,
  type EmitCulledQuadFn,
} from './shapes';
import { DIRS6 } from '../gridQuery';
import { emitArchitecturalTrims } from '../trim/trim';
import {
  resolveStructureTrimProfile,
  resolveTrimProfileAt,
  type StructureTrimOptions,
} from '../trim/trimProfile';
import { emitInteriorBakedMeshes } from '../interior/mesh';
import { buildWindowCoverage } from '../interior/windowCoverage';
import { isNearEnclosedRoom } from '../weather/vertexWeather';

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
  return ownDesc.top === 'glass' && nv === ownIdx;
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
  slice.keys[cellIdx] = (shade.aoCode << 12) | maskTintKey(shade.quantizedTint);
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
    if (voxel <= 0 || isFull[voxel] === 0 || customTags[vIdx] !== null) continue;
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
      copySpanColors(slice.colors, cellIdx, g.scratch.colors);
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
    shadeScratch: { aoCode: 0, flip: false, quantizedTint: 32767, colors },
  };
};

const packGreedyMesh = (
  catalog: SurfaceCatalog,
  g: GreedyState,
  grid: StructureGrid,
  tileTextureCache?: Map<string, TextureAsset>,
  profiles?: StructureTrimOptions['trimProfiles'],
) => {
  const shell = packStructureBatches(
    g.fullBatches.batches,
    g.repeatingKeys,
    g.ctx.batches.batches,
    grid,
    catalog,
    tileTextureCache,
    'struct_atlas',
    'shell',
    profiles,
  );
  const interior = packStructureBatches(
    g.intFullBatches.batches,
    g.intRepeatingKeys,
    g.intBatches.batches,
    grid,
    catalog,
    tileTextureCache,
    'struct_interior_atlas',
    'interior',
  );
  return {
    batches: [...shell.batches, ...interior.batches],
    textures: { ...shell.textures, ...interior.textures },
  };
};

export const buildStructureBakedMesh = (
  catalog: SurfaceCatalog,
  grid: StructureGrid,
  lighting: StructureLightingField,
  customModels: Readonly<Record<string, CompiledModel>>,
  options?: StructureTrimOptions & {
    readonly cutawayY?: number;
    readonly descriptors?: readonly BlockDescriptor[];
    readonly tileTextureCache?: Map<string, TextureAsset>;
  },
): StructureBakedMesh => {
  const maxY = Math.min(grid.size[1], options?.cutawayY ?? grid.size[1]);
  const descriptors = options?.descriptors ?? grid.states.map(describeBlockState);
  const g = initGreedyState(grid, lighting, descriptors, maxY);
  const baseProfile = resolveStructureTrimProfile(grid, options);
  const fullCounts = greedyMeshFullBlocks(g);
  const nonFullCount = emitNonFullBlocks(g, baseProfile);
  const articulatedGables = new Set<GableCellKey>();
  const trimCount = emitArchitecturalTrims(g.ctx, g.scratch, baseProfile, articulatedGables);
  const interiorInstances = shiftInstanceOriginY(
    emitInteriorBakedMeshes(grid, g.intBatches, customModels, maxY, lighting),
    grid.originY ?? 0,
  );
  const packed = packGreedyMesh(catalog, g, grid, options?.tileTextureCache, options?.trimProfiles);
  return {
    batches: packed.batches,
    textures: packed.textures,
    instances: [...collectPropInstances(grid, customModels, maxY), ...interiorInstances],
    rawFaceCount: fullCounts.rawFaces + nonFullCount,
    mergedQuadCount: fullCounts.mergedQuads + nonFullCount,
    trimCount,
    ...(articulatedGables.size > 0 ? { articulatedGables: [...articulatedGables].sort() } : {}),
  };
};
