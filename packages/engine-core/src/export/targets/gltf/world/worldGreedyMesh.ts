import type { WorldProduct } from '../../../../compiler/world/contract';
import { type TerrainMeshBuffers } from './worldBuffer';
import { bitColOffset, getLayerLocal, type ChunkVoxelVolume } from './worldChunkVolume';
import { classifyFaceEdges, consumeEdgeAwareGreedyRectangle } from './worldFaceEdge';
import { type SkyExposureField } from './worldSkyExposure';
import {
  emitFaceSliceQuad,
  FACE_SPECS,
  faceAoRun,
  packFaceLightMergeKey,
  packFaceMergeKey,
} from './worldGreedyFace';
import type { LightBakeField } from './worldLightBake';

const greedyMergeSlice2D = (
  mask: Int32Array,
  edgeMask: Uint16Array,
  uLen: number,
  vLen: number,
  maxRun: number,
  emit: (u: number, v: number, w: number, h: number, key: number, edgeWord: number) => void,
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
      const ao = lightMask && lightMask[start]! >= 0 ? faceAoRun(key) : null;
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

const fillVerticalSliceMask = (
  vol: ChunkVoxelVolume,
  mask: Int32Array,
  edgeMask: Uint16Array,
  ly: number,
  wy: number,
  bit: number,
  aoSteps: number,
  upFace: boolean,
  hasWater: boolean,
  field: SkyExposureField,
  light?: LightBakeField,
  lightMask?: Int32Array,
): boolean => {
  const n = vol.n;
  const faceIdx = upFace ? 0 : 1;
  let any = false;
  mask.fill(0);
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
      const slot = (upFace ? n - 1 - cz : cz) * n + cx;
      const layer = getLayerLocal(vol, cx, ly, cz);
      mask[slot] = packFaceMergeKey(vol, cx, ly, cz, faceIdx, layer, aoSteps, field);
      edgeMask[slot] = classifyFaceEdges(vol, cx, ly, cz, faceIdx, layer, hasWater);
      if (light && lightMask)
        lightMask[slot] = packFaceLightMergeKey(light, cx, ly, cz, faceIdx, slot);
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
  hasWater: boolean,
  field: SkyExposureField,
  light?: LightBakeField,
): void => {
  const n = vol.n;
  const mask = new Int32Array(n * n);
  const edgeMask = new Uint16Array(n * n);
  const lightMask = light ? new Int32Array(n * n) : undefined;
  const faceIdx = upFace ? 0 : 1;
  for (let ly = 0; ly < vol.height; ly += 1) {
    const wy = ly >>> 5;
    const bit = ly & 31;
    if (
      !fillVerticalSliceMask(
        vol,
        mask,
        edgeMask,
        ly,
        wy,
        bit,
        aoSteps,
        upFace,
        hasWater,
        field,
        light,
        lightMask,
      )
    ) {
      continue;
    }
    greedyMergeSlice2D(
      mask,
      edgeMask,
      n,
      n,
      maxRun,
      (u, v, w, h, key, edgeWord) => {
        const zStart = upFace ? n - (v + h) : v;
        emitFaceSliceQuad(vol, product, buf, faceIdx, ly, u, zStart, w, h, key, aoSteps, edgeWord);
      },
      lightMask,
    );
  }
};

const fillLateralColumnMask = (
  vol: ChunkVoxelVolume,
  mask: Int32Array,
  edgeMask: Uint16Array,
  cx: number,
  cz: number,
  uSlot: number,
  faceIdx: 2 | 3 | 4 | 5,
  aoSteps: number,
  hasWater: boolean,
  field: SkyExposureField,
  light?: LightBakeField,
  lightMask?: Int32Array,
): boolean => {
  const [nx, , nz] = FACE_SPECS[faceIdx]!.normal;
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
      const slot = ly * vol.n + uSlot;
      const layer = getLayerLocal(vol, cx, ly, cz);
      mask[slot] = packFaceMergeKey(vol, cx, ly, cz, faceIdx, layer, aoSteps, field);
      edgeMask[slot] = classifyFaceEdges(vol, cx, ly, cz, faceIdx, layer, hasWater);
      if (light && lightMask)
        lightMask[slot] = packFaceLightMergeKey(light, cx, ly, cz, faceIdx, slot);
      any = true;
    }
  }
  return any;
};

const fillLateralSliceColumns = (
  vol: ChunkVoxelVolume,
  mask: Int32Array,
  edgeMask: Uint16Array,
  s: number,
  faceIdx: 2 | 3 | 4 | 5,
  aoSteps: number,
  hasWater: boolean,
  field: SkyExposureField,
  light?: LightBakeField,
  lightMask?: Int32Array,
): boolean => {
  const n = vol.n;
  const alongX = faceIdx === 2 || faceIdx === 3;
  const flipU = faceIdx === 3 || faceIdx === 4;
  mask.fill(0);
  let any = false;
  for (let u = 0; u < n; u += 1) {
    const cx = alongX ? u : s;
    const cz = alongX ? s : u;
    const uSlot = flipU ? n - 1 - u : u;
    if (
      fillLateralColumnMask(
        vol,
        mask,
        edgeMask,
        cx,
        cz,
        uSlot,
        faceIdx,
        aoSteps,
        hasWater,
        field,
        light,
        lightMask,
      )
    ) {
      any = true;
    }
  }
  return any;
};

const emitLateralSlice = (
  vol: ChunkVoxelVolume,
  product: WorldProduct,
  buf: TerrainMeshBuffers,
  mask: Int32Array,
  edgeMask: Uint16Array,
  s: number,
  faceIdx: 2 | 3 | 4 | 5,
  aoSteps: number,
  maxRun: number,
  hasWater: boolean,
  field: SkyExposureField,
  light?: LightBakeField,
  lightMask?: Int32Array,
): void => {
  if (
    !fillLateralSliceColumns(
      vol,
      mask,
      edgeMask,
      s,
      faceIdx,
      aoSteps,
      hasWater,
      field,
      light,
      lightMask,
    )
  ) {
    return;
  }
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
  hasWater: boolean,
  field: SkyExposureField,
  light?: LightBakeField,
): void => {
  const mask = new Int32Array(vol.n * vol.height);
  const edgeMask = new Uint16Array(vol.n * vol.height);
  const lightMask = light ? new Int32Array(vol.n * vol.height) : undefined;
  for (let s = 0; s < vol.n; s += 1) {
    emitLateralSlice(
      vol,
      product,
      buf,
      mask,
      edgeMask,
      s,
      faceIdx,
      aoSteps,
      maxRun,
      hasWater,
      field,
      light,
      lightMask,
    );
  }
};

/**
 * Culls hidden voxel faces with 32-bit column bitboards and emits 2D greedy-merged quads.
 * When `light` is supplied, merges only coplanar faces whose encoded `_LIGHT_BAKE` is exact-affine.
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
  const clampedAo = Math.max(2, Math.min(8, aoSteps));
  const maxRun = Math.max(1, Math.floor(255 / vol.stepM));
  const hasWater = volumeHasWater(vol);
  emitVerticalBitboardFaces(vol, product, buf, clampedAo, true, maxRun, hasWater, field, light);
  if (isLod0 || product.caves.length > 0) {
    emitVerticalBitboardFaces(vol, product, buf, clampedAo, false, maxRun, hasWater, field, light);
  }
  for (const faceIdx of [2, 3, 4, 5] as const) {
    emitLateralBitboardFaces(vol, product, buf, clampedAo, faceIdx, maxRun, hasWater, field, light);
  }
};
