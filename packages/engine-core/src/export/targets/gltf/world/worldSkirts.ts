import type { WorldProduct } from '../../../../compiler/world/contract';
import type { TerrainMeshBuffers } from './worldBuffer';
import { bitColOffset, getLayerLocal, type ChunkVoxelVolume } from './worldChunkVolume';
import { FACE_SPECS, packFaceLightMergeKey, packFaceMergeKey } from './worldGreedyFace';
import {
  projectTerrainAo,
  emitLateralMask,
  terrainMaxRun,
  TERRAIN_AO_STEPS,
} from './worldGreedyMesh';
import type { LightBakeField } from './worldLightBake';
import type { SkyExposureField } from './worldSkyExposure';
import { opaqueAt } from './terrainFaceCoverage';
import { TERRAIN_SKIRT_INSET } from './worldBorder';

type LateralFace = 2 | 3 | 4 | 5;
export type SkirtNeighbours = ReadonlyMap<LateralFace, readonly ChunkVoxelVolume[]>;

export const skirtNeighbours = (
  product: WorldProduct,
  x: number,
  z: number,
  read: (x: number, z: number) => readonly ChunkVoxelVolume[],
): SkirtNeighbours => {
  const { size, chunkSize } = product.heightfield;
  const out = new Map<LateralFace, readonly ChunkVoxelVolume[]>();
  for (const face of [2, 3, 4, 5] as const) {
    const [dx, , dz] = FACE_SPECS[face]!.normal;
    const ox = x + dx * chunkSize,
      oz = z + dz * chunkSize;
    if (ox >= -size / 2 && oz >= -size / 2 && ox < size / 2 && oz < size / 2)
      out.set(face, read(ox, oz));
  }
  return out;
};

interface Opposite {
  readonly vol: ChunkVoxelVolume;
  readonly column: number;
  readonly floor: number;
}

// Alignment padding below a continuous substrate is outside the shared mesh domain.
const solidThrough = (v: ChunkVoxelVolume, col: number, y: number): boolean => {
  const last = Math.floor((y - v.minY) / v.stepY);
  for (let i = 0; i <= last; i++) if (!opaqueAt(v, col, i)) return false;
  return true;
};

const overlapColumns = (
  a: ChunkVoxelVolume,
  col: number,
  face: LateralFace,
  u: number,
  neighbours: readonly ChunkVoxelVolume[],
): Opposite[] => {
  const out: Opposite[] = [];
  for (const b of neighbours) {
    const fixed = face % 2 === 0 ? 1 : b.n;
    const end = Math.ceil(((u + 1) * b.n) / a.n);
    for (let j = Math.floor((u * b.n) / a.n); j < end; j++) {
      const column = face < 4 ? bitColOffset(b, j + 1, fixed) : bitColOffset(b, fixed, j + 1);
      const base = Math.max(a.minY, b.minY);
      const continuous = solidThrough(a, col, base) && solidThrough(b, column, base);
      const floor = continuous ? base : Math.min(a.terrainFloorY, b.minY);
      out.push({ vol: b, column, floor });
    }
  }
  return out;
};

const hasOpening = (opposite: readonly Opposite[], lo: number, hi: number): boolean => {
  for (const { vol, column, floor } of opposite) {
    if (hi <= floor) continue;
    const first = Math.floor((Math.max(lo, floor) - vol.minY) / vol.stepY);
    const end = Math.ceil((hi - vol.minY) / vol.stepY);
    for (let y = first; y < end; y++) if (!opaqueAt(vol, column, y)) return true;
  }
  return false;
};

interface SkirtSlice {
  readonly vol: ChunkVoxelVolume;
  readonly field: SkyExposureField;
  readonly light: LightBakeField | undefined;
  readonly mask: Int32Array;
  readonly lightMask: Int32Array | undefined;
  readonly face: LateralFace;
  readonly fixed: number;
  readonly flip: boolean;
  readonly projectAo: boolean;
}

const fillColumn = (
  slice: SkirtSlice,
  u: number,
  neighbours: readonly ChunkVoxelVolume[],
): void => {
  const { vol, field, light, mask, lightMask, face, fixed, flip } = slice;
  const x = face < 4 ? u : fixed,
    z = face < 4 ? fixed : u;
  const [dx, , dz] = FACE_SPECS[face]!.normal;
  const col = bitColOffset(vol, x + 1, z + 1);
  const halo = bitColOffset(vol, x + 1 + dx, z + 1 + dz);
  const opposite = overlapColumns(vol, col, face, u, neighbours);
  for (let word = 0; word < vol.wordsY; word++) {
    let culled = vol.opaqueBits[col + word]! & vol.opaqueBits[halo + word]!;
    while (culled) {
      const y = 32 * word + 31 - Math.clz32(culled & -culled);
      culled &= culled - 1;
      const lo = vol.minY + y * vol.stepY;
      if (!hasOpening(opposite, lo, lo + vol.stepY)) continue;
      const slot = y * vol.n + (flip ? vol.n - 1 - u : u);
      mask[slot] = packFaceMergeKey(
        vol,
        x,
        y,
        z,
        face,
        getLayerLocal(vol, x, y, z),
        TERRAIN_AO_STEPS,
        field,
      );
      if (light && lightMask) lightMask[slot] = packFaceLightMergeKey(light, x, y, z, face, slot);
    }
  }
};

/** Sample attributes on the culled plane, then move only the new positions inward. */
const emitSlice = (slice: SkirtSlice, product: WorldProduct, buf: TerrainMeshBuffers): void => {
  const { vol, face, fixed, mask, lightMask } = slice;
  const first = buf.positions.length;
  emitLateralMask(
    vol,
    product,
    buf,
    mask,
    fixed,
    face,
    TERRAIN_AO_STEPS,
    terrainMaxRun(vol),
    slice.projectAo,
    lightMask,
  );
  const axis = face < 4 ? 2 : 0;
  const delta = FACE_SPECS[face]!.normal[axis] * TERRAIN_SKIRT_INSET;
  for (let i = first + axis; i < buf.positions.length; i += 3)
    buf.positions[i] = buf.positions[i]! - delta;
};

export const emitTerrainSkirts = (
  vol: ChunkVoxelVolume,
  product: WorldProduct,
  buf: TerrainMeshBuffers,
  neighbours: SkirtNeighbours,
  field: SkyExposureField,
  light?: LightBakeField,
) => {
  const first = buf.positions.length / 3;
  const projectAo = projectTerrainAo(vol, product, light);
  const mask = new Int32Array(vol.n * vol.height);
  const lightMask = light ? new Int32Array(mask.length) : undefined;
  for (const [face, tiers] of neighbours) {
    const fixed = face % 2 === 0 ? vol.n - 1 : 0;
    const flip = face === 3 || face === 4;
    const slice = { vol, field, light, mask, lightMask, face, fixed, flip, projectAo };
    mask.fill(0);
    for (let u = 0; u < vol.n; u++) fillColumn(slice, u, tiers);
    emitSlice(slice, product, buf);
  }
  return { first, count: buf.positions.length / 3 - first };
};
