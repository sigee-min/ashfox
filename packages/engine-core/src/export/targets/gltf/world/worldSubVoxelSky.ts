import type { WorldProduct } from '../../../../compiler/world/contract';
import { getLayerLocal, type ChunkVoxelVolume, type SubVoxelEntry } from './worldChunkVolume';
import { airCellSkyExposure, type SkyExposureField } from './worldSkyExposure';
import { computePointSkyAccess } from './worldSkyLight';

/** Sub-voxel lighting inputs: cave sky access, per-face rain exposure, and sky-light AO. */

export interface SubVoxelSkyContext {
  readonly product: WorldProduct;
  readonly field: SkyExposureField;
}

/** 3-bit exposure levels of the air above (`up`, also used by sides) and below (`down`). */
export interface SubVoxelExposure {
  readonly up: number;
  readonly down: number;
}

/** Cave sky access (`_SKY_ACCESS`) and per-face above-ground rain exposure (`_SKY_EXPOSURE`). */
export interface SubVoxelSky {
  readonly access: number;
  readonly exposure: SubVoxelExposure;
}

/**
 * Top and side faces are as wet as the air above the sub-voxel; the underside is as wet as the
 * air it faces: the lower half of its own cell for a top-half entry, else the cell below. A
 * bridge deck slab is wet on top and dry underneath. An underside resting on a solid voxel is
 * hidden, so it reuses the top level and never splits a merge.
 */
export const subVoxelExposure = (
  vol: ChunkVoxelVolume,
  ctx: SubVoxelSkyContext,
  sv: SubVoxelEntry,
): SubVoxelExposure => {
  const up = airCellSkyExposure(vol, ctx.field, sv.x, sv.y + 1, sv.z);
  const belowY = sv.half === 'top' ? sv.y : sv.y - 1;
  if (sv.half === 'bottom' && getLayerLocal(vol, sv.x, belowY, sv.z) >= 0) return { up, down: up };
  return { up, down: airCellSkyExposure(vol, ctx.field, sv.x, belowY, sv.z) };
};

export const sameExposure = (a: SubVoxelExposure, b: SubVoxelExposure): boolean =>
  a.up === b.up && a.down === b.down;

export const subSkyAndAo = (
  vol: ChunkVoxelVolume,
  ctx: SubVoxelSkyContext,
  sv: SubVoxelEntry,
): readonly [number, SubVoxelSky] => {
  const { product } = ctx;
  const sIdx = (sv.z + 1) * vol.stride + (sv.x + 1);
  const v = vol.skyLight[sIdx * vol.height + sv.y] ?? 255;
  const ao = 0.65 + (v / 255) * 0.35;
  const sky =
    product.caves.length > 0
      ? computePointSkyAccess(
          product,
          vol.originX + (sv.x + 0.5) * vol.stepM,
          vol.minY + (sv.y + 0.5) * vol.stepY,
          vol.originZ + (sv.z + 0.5) * vol.stepM,
        )
      : 1;
  return [ao, { access: sky, exposure: subVoxelExposure(vol, ctx, sv) }];
};
