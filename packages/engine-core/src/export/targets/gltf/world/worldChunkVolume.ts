import { hangingEmissions } from '../../../../../../library/sdk/language/interior';
import {
  VOXEL_GI_BRICK_CORE,
  VOXEL_GI_BRICK_HALO,
  VOXEL_GI_SCHEMA_VERSION,
  subVoxelCoverage,
  type VoxelGiChunkMeta,
} from '../../../../../../library/sdk/spec/voxelGi';
import type { sourceTable } from './surfaceRegistry';
import type { OverhangColliderBox } from './worldColliders';
import { noteHaloSubVoxel } from './worldShelter';

export type WorldWindowTone = import('../../../../compiler/world/contract').WindowTone;

export type SubVoxelKind =
  | 'slab'
  | 'stair'
  | 'wall'
  | 'fence'
  | 'pane'
  | 'door'
  | 'trapdoor'
  | 'boxes'
  | typeof hangingEmissions.lantern
  | 'carpet'
  | 'vine'
  | 'curb'
  | 'drain';

export interface SubVoxelEntry {
  readonly curbHeightM?: number;
  readonly x: number;
  readonly y: number;
  readonly z: number;
  readonly kind: SubVoxelKind;
  readonly boxes?: import('../../../../compiler/structure/tiles').BlockDescriptor['boxes'];
  readonly layer: number;
  readonly facing: 0 | 90 | 180 | 270;
  readonly half: 'bottom' | 'top';
  readonly connMask: number;
  readonly frameLayer?: number;
  readonly paneGrid?: readonly [number, number];
  readonly windowTone?: WorldWindowTone;
}

export interface MixedBorderCell {
  readonly cx: number;
  readonly cz: number;
  readonly topLy: number;
  readonly topY: number;
  readonly record: import('../../../../compiler/world/contract').StreetSectionRecord;
}

export interface StreetSideSample {
  readonly layer: number;
  readonly curbH: number;
}

export interface StreetCellBorder {
  readonly topLy: number;
  /** Visible dominant surface on `[-X, +X, +Z, -Z]` matching `WORLD_FACE_EDGE` bit order. */
  readonly sides: readonly [StreetSideSample, StreetSideSample, StreetSideSample, StreetSideSample];
}

export interface StreetEdgePlan {
  readonly replaced: Map<number, number>;
  /** Keyed by padded column `(cz + 1) * vol.stride + (cx + 1)` across `[-1..n]`. */
  readonly sideBorders: ReadonlyMap<number, StreetCellBorder>;
  readonly quadSlots: number[];
  readonly cells: readonly MixedBorderCell[];
}

export interface ChunkVoxelVolume {
  readonly surface: ReturnType<typeof sourceTable>;
  readonly surfaceFlags: ReturnType<typeof sourceTable>['flags'];
  readonly originX: number;
  readonly originZ: number;
  readonly n: number;
  readonly stride: number;
  readonly stepM: number;
  readonly stepY: number;
  readonly minY: number;
  /** The source-driven floor before alignment pads the volume downward. */
  readonly terrainFloorY: number;
  readonly height: number;
  readonly wordsY: number;
  readonly layers: Uint16Array;
  readonly barkAxes: Map<number, number>;
  readonly opaqueBits: Uint32Array;
  readonly skyLight: Uint8Array;
  readonly wetCol: Uint8Array;
  /** Local voxel Y of the water surface per padded column (`-1` when dry). */
  readonly waterTopLy: Int16Array;
  readonly colTops: Int32Array;
  readonly topRot90?: Uint8Array;
  readonly subVoxels: SubVoxelEntry[];
  readonly subMap: Map<number, number>;
  /** Final sub-voxel kind per padded halo cell; core occupancy lives in `subMap`. */
  readonly haloSubKinds: Map<number, SubVoxelKind>;
  readonly overhangColliders: OverhangColliderBox[];
  readonly sharedArchitectureVoxels: Set<number> | null;
  /** `layers` indices of block-light emitters, from stamped descriptors (layers are shared). */
  readonly lightEmitters: Set<number>;
  /** Transient LOD0 mixed street-border replacement plan consumed by `emitChunkSubVoxels`. */
  streetEdge?: StreetEdgePlan;
}

export interface VolumeYRange {
  readonly minY: number;
  readonly maxY: number;
  /** Set when carrying alignment padding from the source volume. */
  readonly terrainFloorY?: number;
}

export const voxelIndex = (vol: ChunkVoxelVolume, px: number, ly: number, pz: number): number =>
  (pz * vol.stride + px) * vol.height + ly;

export const inVolume = (vol: ChunkVoxelVolume, px: number, ly: number, pz: number): boolean =>
  px >= 0 && px < vol.stride && pz >= 0 && pz < vol.stride && ly >= 0 && ly < vol.height;

export const bitColOffset = (vol: ChunkVoxelVolume, px: number, pz: number): number =>
  (pz * vol.stride + px) * vol.wordsY;

export const setVoxelLocal = (
  vol: ChunkVoxelVolume,
  cx: number,
  ly: number,
  cz: number,
  layer: number,
  architecture = false,
  emitsLight = false,
): void => {
  const px = cx + 1;
  const pz = cz + 1;
  if (!inVolume(vol, px, ly, pz)) return;
  const idx = voxelIndex(vol, px, ly, pz);
  if (!Number.isInteger(layer) || layer < 0 || layer >= 65535)
    throw new RangeError('Invalid voxel surface layer ' + layer);
  if (vol.barkAxes.size) vol.barkAxes.delete(idx);
  vol.layers[idx] = layer + 1;
  if (
    architecture &&
    vol.sharedArchitectureVoxels !== null &&
    !vol.surfaceFlags[layer]?.architecture
  ) {
    vol.sharedArchitectureVoxels.add(idx);
  } else vol.sharedArchitectureVoxels?.delete(idx);
  // Most volumes hold no emitter, so the common overwrite skips the set lookup.
  if (emitsLight) vol.lightEmitters.add(idx);
  else if (vol.lightEmitters.size > 0) vol.lightEmitters.delete(idx);
  const bIdx = bitColOffset(vol, px, pz) + (ly >>> 5);
  vol.opaqueBits[bIdx] = (vol.opaqueBits[bIdx]! | (1 << (ly & 31))) >>> 0;
};

export const clearVoxelLocal = (
  vol: ChunkVoxelVolume,
  cx: number,
  ly: number,
  cz: number,
): void => {
  const px = cx + 1;
  const pz = cz + 1;
  if (!inVolume(vol, px, ly, pz)) return;
  const idx = voxelIndex(vol, px, ly, pz);
  if (vol.barkAxes.size) vol.barkAxes.delete(idx);
  vol.layers[idx] = 0;
  vol.sharedArchitectureVoxels?.delete(idx);
  if (vol.lightEmitters.size > 0) vol.lightEmitters.delete(idx);
  const bIdx = bitColOffset(vol, px, pz) + (ly >>> 5);
  vol.opaqueBits[bIdx] = (vol.opaqueBits[bIdx]! & ~(1 << (ly & 31))) >>> 0;
};

const worldCellX = (vol: ChunkVoxelVolume, wx: number): number =>
  Math.floor((wx - vol.originX) / vol.stepM);
const worldCellY = (vol: ChunkVoxelVolume, wy: number): number =>
  Math.floor((wy - vol.minY) / vol.stepY);
const worldCellZ = (vol: ChunkVoxelVolume, wz: number): number =>
  Math.floor((wz - vol.originZ) / vol.stepM);

export const setVoxelWorld = (
  vol: ChunkVoxelVolume,
  wx: number,
  wy: number,
  wz: number,
  layer: number,
  architecture = false,
  emitsLight = false,
): void =>
  setVoxelLocal(
    vol,
    worldCellX(vol, wx),
    worldCellY(vol, wy),
    worldCellZ(vol, wz),
    layer,
    architecture,
    emitsLight,
  );

export const getLayerLocal = (
  vol: ChunkVoxelVolume,
  cx: number,
  ly: number,
  cz: number,
): number => {
  const px = cx + 1;
  const pz = cz + 1;
  if (!inVolume(vol, px, ly, pz)) return -1;
  const v = vol.layers[voxelIndex(vol, px, ly, pz)]!;
  return v === 0 ? -1 : v - 1;
};

export const getLayerWorld = (vol: ChunkVoxelVolume, wx: number, wy: number, wz: number): number =>
  getLayerLocal(vol, worldCellX(vol, wx), worldCellY(vol, wy), worldCellZ(vol, wz));

export const addSubVoxelLocal = (vol: ChunkVoxelVolume, entry: SubVoxelEntry): void => {
  const inCore = entry.x >= 0 && entry.x < vol.n && entry.z >= 0 && entry.z < vol.n;
  if (!inCore) {
    noteHaloSubVoxel(vol, entry);
    return;
  }
  if (entry.y < 0 || entry.y >= vol.height) return;
  clearVoxelLocal(vol, entry.x, entry.y, entry.z);
  const key = (entry.z * vol.n + entry.x) * vol.height + entry.y;
  const prev = vol.subMap.get(key);
  if (prev !== undefined) {
    vol.subVoxels[prev] = entry;
    return;
  }
  vol.subMap.set(key, vol.subVoxels.length);
  vol.subVoxels.push(entry);
};

const BOX_SIXTEENTH = 1 / 16;

const normalizeOpaqueGiBoxes = (
  boxes: NonNullable<SubVoxelEntry['boxes']>,
): {
  readonly from: readonly [number, number, number];
  readonly to: readonly [number, number, number];
}[] => {
  const out: {
    readonly from: readonly [number, number, number];
    readonly to: readonly [number, number, number];
  }[] = [];
  for (const box of boxes) {
    if (box.layer === 'emissive') continue;
    out.push({
      from: [box.from[0] * BOX_SIXTEENTH, box.from[1] * BOX_SIXTEENTH, box.from[2] * BOX_SIXTEENTH],
      to: [box.to[0] * BOX_SIXTEENTH, box.to[1] * BOX_SIXTEENTH, box.to[2] * BOX_SIXTEENTH],
    });
  }
  return out;
};

/** Physical subvoxel occupancy fraction in `[0, 1]` derived from kind and actual box geometry. */
export const chunkSubVoxelCoverage = (entry: SubVoxelEntry): number => {
  if (entry.boxes && entry.boxes.length > 0) {
    const normalized = normalizeOpaqueGiBoxes(entry.boxes);
    return normalized.length === 0 ? 0 : subVoxelCoverage('boxes', normalized, entry.curbHeightM);
  }
  return subVoxelCoverage(entry.kind, undefined, entry.curbHeightM);
};

/** Derives the shipped GI brick core cell spacing (metres) from a chunk's horizontal span. */
export const chunkGiCellScaleM = (spanM: number): number => spanM / VOXEL_GI_BRICK_CORE;

/** Derives canonical chunk GI metadata (coordinates, cell scale, world bounds, validity). */
export const extractChunkGiMeta = (vol: ChunkVoxelVolume): VoxelGiChunkMeta => {
  const spanM = vol.n * vol.stepM;
  const cx = Math.floor(vol.originX / Math.max(1e-6, spanM));
  const cz = Math.floor(vol.originZ / Math.max(1e-6, spanM));
  const valid =
    Number.isFinite(vol.originX) &&
    Number.isFinite(vol.originZ) &&
    Number.isFinite(vol.minY) &&
    Number.isFinite(vol.stepM) &&
    vol.stepM > 0 &&
    vol.height > 0 &&
    vol.n > 0;
  return {
    schemaVersion: VOXEL_GI_SCHEMA_VERSION,
    cx,
    cz,
    cellScaleM: chunkGiCellScaleM(spanM),
    boundsMin: [vol.originX, vol.minY, vol.originZ],
    boundsMax: [vol.originX + spanM, vol.minY + vol.height * vol.stepY, vol.originZ + spanM],
    valid,
    brickCore: VOXEL_GI_BRICK_CORE,
    brickHalo: VOXEL_GI_BRICK_HALO,
    staticBounceExcluded: true,
  };
};

export const addSubVoxelWorld = (
  vol: ChunkVoxelVolume,
  wx: number,
  wy: number,
  wz: number,
  kind: SubVoxelKind,
  layer: number,
  facing: 0 | 90 | 180 | 270,
  half: 'bottom' | 'top' = 'bottom',
  connMask = 0,
  boxes?: SubVoxelEntry['boxes'],
): void =>
  addSubVoxelLocal(vol, {
    x: worldCellX(vol, wx),
    y: worldCellY(vol, wy),
    z: worldCellZ(vol, wz),
    kind,
    ...(boxes ? { boxes } : {}),
    layer,
    facing,
    half,
    connMask,
  });
