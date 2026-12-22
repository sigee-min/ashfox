import type { WorldProduct } from '../../../../compiler/world/contract';
import { type TerrainMeshBuffers } from './worldBuffer';
import { bitColOffset, getLayerLocal, type ChunkVoxelVolume } from './worldChunkVolume';
import { faceEdgeClassifier, consumeEdgeAwareGreedyRectangle } from './worldFaceEdge';
import { type SkyExposureField } from './worldSkyExposure';
import {
  emitFaceSliceQuad,
  FACE_SPECS,
  faceAoRun,
  packFaceLightMergeKey,
  packFaceMergeKey,
} from './worldGreedyFace';
import { blockLightReaches } from './worldBlockLight';
import type { LightBakeField } from './worldLightBake';
import { prepareStreetEdgePlan, resolveTopFaceEdgeWord } from './worldStreetEdge';

export const terrainMaxRun = (vol: ChunkVoxelVolume): number =>
  Math.max(1, Math.floor(255 / vol.stepM));
export const TERRAIN_AO_STEPS = 8;

// Baked faces can merge along affine AO ramps. Match that partition in the
// unbaked mesh outside block-light reach, where only bounce can split it.
export const projectTerrainAo = (
  vol: ChunkVoxelVolume,
  product: WorldProduct,
  light?: LightBakeField,
): boolean =>
  Boolean(light) || !blockLightReaches(product, vol.originX, vol.originZ, vol.n, vol.stepM);

const greedyMergeSlice2D = (
  mask: Int32Array,
  edgeMask: Uint16Array,
  uLen: number,
  vLen: number,
  maxRun: number,
  emit: (u: number, v: number, w: number, h: number, key: number, edgeWord: number) => void,
  projectAo: boolean,
  lightMask?: Int32Array,
): void => {
  for (let v = 0; v < vLen; v += 1) {
    for (let u = 0; u < uLen;) {
      const start = v * uLen + u;
      const key = mask[start]!;
      if (key === 0) {
        u += 1;
        continue;
      }
      // Non-affine light cells have unique keys and must remain single quads.
      const ao = projectAo && (!lightMask || lightMask[start]! >= 0) ? faceAoRun(key) : null;
      const span = consumeEdgeAwareGreedyRectangle(
        mask,
        edgeMask,
        uLen,
        start,
        Math.min(uLen - u, maxRun),
        Math.min(vLen - v, maxRun),
        lightMask,
        ao?.keyAt,
      );
      const edgeWord = (span >>> 16) & 0xfff;
      const w = (span >>> 8) & 0xff;
      const h = span & 0xff;
      emit(u, v, w, h, ao?.mergedKey(w, h) ?? key, edgeWord);
      u += w;
    }
  }
};

const verticalNeighborBit = (
  vol: ChunkVoxelVolume,
  bOff: number,
  word: number,
  bit: number,
  wy: number,
  upFace: boolean,
): number => {
  if (upFace) {
    if (bit < 31) return (word >>> (bit + 1)) & 1;
    return wy + 1 < vol.wordsY ? vol.opaqueBits[bOff + 1]! & 1 : 0;
  }
  if (bit > 0) return (word >>> (bit - 1)) & 1;
  return wy > 0 ? (vol.opaqueBits[bOff - 1]! >>> 31) & 1 : 0;
};

const volumeHasWater = (vol: ChunkVoxelVolume): boolean => {
  const tops = vol.waterTopLy;
  for (let i = 0; i < tops.length; i += 1) {
    if (tops[i]! >= 0) return true;
  }
  return false;
};

interface SliceMaskContext {
  readonly vol: ChunkVoxelVolume;
  readonly mask: Int32Array;
  readonly edgeMask: Uint16Array;
  readonly faceIdx: 0 | 1 | 2 | 3 | 4 | 5;
  readonly aoSteps: number;
  readonly classify: ReturnType<typeof faceEdgeClassifier>;
  readonly field: SkyExposureField;
  readonly light?: LightBakeField;
  readonly lightMask?: Int32Array;
}

const createSliceMaskContext = (
  vol: ChunkVoxelVolume,
  size: number,
  faceIdx: 0 | 1 | 2 | 3 | 4 | 5,
  aoSteps: number,
  hasWater: boolean,
  field: SkyExposureField,
  light?: LightBakeField,
): SliceMaskContext => ({
  vol,
  mask: new Int32Array(size),
  edgeMask: new Uint16Array(size),
  faceIdx,
  aoSteps,
  classify: faceEdgeClassifier(vol, faceIdx, hasWater),
  field,
  light,
  lightMask: light ? new Int32Array(size) : undefined,
});

const writeFaceMaskSlot = (
  ctx: SliceMaskContext,
  slot: number,
  cx: number,
  ly: number,
  cz: number,
  streetEdge?: NonNullable<ChunkVoxelVolume['streetEdge']>,
): void => {
  const layer = getLayerLocal(ctx.vol, cx, ly, cz);
  ctx.mask[slot] = packFaceMergeKey(
    ctx.vol,
    cx,
    ly,
    cz,
    ctx.faceIdx,
    layer,
    ctx.aoSteps,
    ctx.field,
  );
  const rawEdge = ctx.classify(cx, ly, cz, layer);
  ctx.edgeMask[slot] =
    ctx.faceIdx === 0
      ? resolveTopFaceEdgeWord(ctx.vol, streetEdge, cx, ly, cz, layer, rawEdge)
      : rawEdge;
  if (ctx.light && ctx.lightMask) {
    ctx.lightMask[slot] = packFaceLightMergeKey(ctx.light, cx, ly, cz, ctx.faceIdx, slot);
  }
};

interface DeferredTopCell {
  readonly cx: number;
  readonly cz: number;
  readonly key: number;
  readonly edgeWord: number;
}

const fillVerticalSliceMask = (
  ctx: SliceMaskContext,
  ly: number,
  wy: number,
  bit: number,
  upFace: boolean,
  streetEdge?: NonNullable<ChunkVoxelVolume['streetEdge']>,
  deferred?: DeferredTopCell[],
): boolean => {
  const { vol, mask } = ctx;
  const n = vol.n;
  let any = false;
  mask.fill(0);
  if (deferred) deferred.length = 0;
  for (let cz = 0; cz < n; cz += 1) {
    for (let cx = 0; cx < n; cx += 1) {
      const bOff = bitColOffset(vol, cx + 1, cz + 1) + wy;
      const word = vol.opaqueBits[bOff]!;
      if (
        ((word >>> bit) & 1) === 0 ||
        verticalNeighborBit(vol, bOff, word, bit, wy, upFace) !== 0
      ) {
        continue;
      }
      if (upFace && deferred && streetEdge?.replaced.get(cz * n + cx) === ly) {
        const layer = getLayerLocal(vol, cx, ly, cz);
        deferred.push({
          cx,
          cz,
          key: packFaceMergeKey(vol, cx, ly, cz, 0, layer, ctx.aoSteps, ctx.field),
          edgeWord: resolveTopFaceEdgeWord(
            vol,
            streetEdge,
            cx,
            ly,
            cz,
            layer,
            ctx.classify(cx, ly, cz, layer),
          ),
        });
        any = true;
        continue;
      }
      const slot = (upFace ? n - 1 - cz : cz) * n + cx;
      writeFaceMaskSlot(ctx, slot, cx, ly, cz, upFace ? streetEdge : undefined);
      any = true;
    }
  }
  return any;
};

const emitVerticalBitboardFaces = (
  vol: ChunkVoxelVolume,
  product: WorldProduct,
  buf: TerrainMeshBuffers,
  aoSteps: number,
  upFace: boolean,
  maxRun: number,
  projectAo: boolean,
  hasWater: boolean,
  field: SkyExposureField,
  light?: LightBakeField,
  streetEdge?: NonNullable<ChunkVoxelVolume['streetEdge']>,
): void => {
  const n = vol.n;
  const faceIdx = upFace ? 0 : 1;
  const ctx = createSliceMaskContext(vol, n * n, faceIdx, aoSteps, hasWater, field, light);
  const deferred: DeferredTopCell[] | undefined = upFace && streetEdge ? [] : undefined;
  for (let ly = 0; ly < vol.height; ly += 1) {
    if (!fillVerticalSliceMask(ctx, ly, ly >>> 5, ly & 31, upFace, streetEdge, deferred)) continue;
    greedyMergeSlice2D(
      ctx.mask,
      ctx.edgeMask,
      n,
      n,
      maxRun,
      (u, v, w, h, key, edgeWord) => {
        const zStart = upFace ? n - (v + h) : v;
        emitFaceSliceQuad(vol, product, buf, faceIdx, ly, u, zStart, w, h, key, aoSteps, edgeWord);
      },
      projectAo,
      ctx.lightMask,
    );
    if (deferred && streetEdge) {
      for (const d of deferred) {
        streetEdge.quadSlots.push(buf.positions.length / 12);
        emitFaceSliceQuad(vol, product, buf, 0, ly, d.cx, d.cz, 1, 1, d.key, aoSteps, d.edgeWord);
      }
    }
  }
};

const fillLateralColumnMask = (
  ctx: SliceMaskContext,
  cx: number,
  cz: number,
  uSlot: number,
): boolean => {
  const { vol } = ctx;
  const [nx, , nz] = FACE_SPECS[ctx.faceIdx]!.normal;
  const colOff = bitColOffset(vol, cx + 1, cz + 1);
  const nbOff = bitColOffset(vol, cx + 1 + nx, cz + 1 + nz);
  let any = false;
  for (let wy = 0; wy < vol.wordsY; wy += 1) {
    let exposed = (vol.opaqueBits[colOff + wy]! & ~vol.opaqueBits[nbOff + wy]!) >>> 0;
    while (exposed !== 0) {
      const tz = 31 - Math.clz32(exposed & -exposed);
      exposed &= ~(1 << tz);
      const ly = (wy << 5) + tz;
      if (ly >= vol.height) break;
      writeFaceMaskSlot(ctx, ly * vol.n + uSlot, cx, ly, cz);
      any = true;
    }
  }
  return any;
};

const fillLateralSliceColumns = (ctx: SliceMaskContext, s: number): boolean => {
  const { vol, faceIdx, mask } = ctx;
  const n = vol.n;
  const alongX = faceIdx === 2 || faceIdx === 3;
  const flipU = faceIdx === 3 || faceIdx === 4;
  mask.fill(0);
  let any = false;
  for (let u = 0; u < n; u += 1) {
    const cx = alongX ? u : s;
    const cz = alongX ? s : u;
    const uSlot = flipU ? n - 1 - u : u;
    if (fillLateralColumnMask(ctx, cx, cz, uSlot)) any = true;
  }
  return any;
};

export const emitLateralMask = (
  vol: ChunkVoxelVolume,
  product: WorldProduct,
  buf: TerrainMeshBuffers,
  mask: Int32Array,
  s: number,
  faceIdx: 2 | 3 | 4 | 5,
  aoSteps: number,
  maxRun: number,
  projectAo: boolean,
  lightMask?: Int32Array,
  edgeMask: Uint16Array = new Uint16Array(mask.length),
): void => {
  const n = vol.n;
  const flipU = faceIdx === 3 || faceIdx === 4;
  greedyMergeSlice2D(
    mask,
    edgeMask,
    n,
    vol.height,
    maxRun,
    (uStart, vStart, w, h, key, edgeWord) => {
      const worldU = flipU ? n - (uStart + w) : uStart;
      emitFaceSliceQuad(
        vol,
        product,
        buf,
        faceIdx,
        s,
        worldU,
        vStart,
        w,
        h,
        key,
        aoSteps,
        edgeWord,
      );
    },
    projectAo,
    lightMask,
  );
};

const emitLateralBitboardFaces = (
  vol: ChunkVoxelVolume,
  product: WorldProduct,
  buf: TerrainMeshBuffers,
  aoSteps: number,
  faceIdx: 2 | 3 | 4 | 5,
  maxRun: number,
  projectAo: boolean,
  hasWater: boolean,
  field: SkyExposureField,
  light?: LightBakeField,
): void => {
  const ctx = createSliceMaskContext(
    vol,
    vol.n * vol.height,
    faceIdx,
    aoSteps,
    hasWater,
    field,
    light,
  );
  for (let s = 0; s < vol.n; s += 1) {
    if (!fillLateralSliceColumns(ctx, s)) continue;
    emitLateralMask(
      vol,
      product,
      buf,
      ctx.mask,
      s,
      faceIdx,
      aoSteps,
      maxRun,
      projectAo,
      ctx.lightMask,
      ctx.edgeMask,
    );
  }
};

/**
 * Culls hidden voxel faces with 32-bit column bitboards and emits 2D greedy-merged quads.
 * When `light` is supplied, merges only coplanar faces whose encoded `_LIGHT_ST` is exact-affine.
 */
export const emitBitboardGreedyMesh = (
  vol: ChunkVoxelVolume,
  product: WorldProduct,
  buf: TerrainMeshBuffers,
  aoSteps: number,
  isLod0: boolean,
  field: SkyExposureField,
  light?: LightBakeField,
): void => {
  const projectAo = projectTerrainAo(vol, product, light);
  const clampedAo = Math.max(2, Math.min(8, aoSteps));
  const maxRun = terrainMaxRun(vol);
  const hasWater = volumeHasWater(vol);
  const streetEdge = isLod0 ? prepareStreetEdgePlan(vol, product) : null;
  vol.streetEdge = streetEdge ?? undefined;
  emitVerticalBitboardFaces(
    vol,
    product,
    buf,
    clampedAo,
    true,
    maxRun,
    projectAo,
    hasWater,
    field,
    light,
    streetEdge ?? undefined,
  );
  if (isLod0 || product.caves.length > 0) {
    emitVerticalBitboardFaces(
      vol,
      product,
      buf,
      clampedAo,
      false,
      maxRun,
      projectAo,
      hasWater,
      field,
      light,
    );
  }
  for (const faceIdx of [2, 3, 4, 5] as const) {
    emitLateralBitboardFaces(
      vol,
      product,
      buf,
      clampedAo,
      faceIdx,
      maxRun,
      projectAo,
      hasWater,
      field,
      light,
    );
  }
};
