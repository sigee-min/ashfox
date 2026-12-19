import * as THREE from 'three';
import {
  SURFACE_CLASS_INDEX,
  SURFACE_CLASS_OPTICS,
  SURFACE_FLAG_BITS,
  SURFACE_VARIATION_MASK,
  type SurfaceClassId,
  type SurfaceVariation,
} from '../../spec/surface';
import { ASHFOX_SURFACE_CLASS_COUNT, MAX_ASHFOX_SURFACE_LAYERS } from './adapter';

export type AshfoxTerrainSurfaceVariation = SurfaceVariation;
export type AshfoxTerrainSurfaceClassId = SurfaceClassId;

export interface AshfoxTerrainSurfaceLayerMeta {
  readonly wet: boolean;
  readonly snow: boolean;
  readonly triplanar: boolean;
  readonly variation: AshfoxTerrainSurfaceVariation;
  readonly surfaceClass: AshfoxTerrainSurfaceClassId;
  readonly borderLayer: number;
  readonly connectClass: number;
  readonly weatheringClass?: string;
  readonly porosity?: number;
  readonly puddleAffinity?: number;
  readonly hasBasinPotential?: boolean;
}

const packUnitByte = (value: number | undefined): number =>
  typeof value === 'number' && Number.isFinite(value)
    ? Math.round(Math.max(0, Math.min(1, value)) * SURFACE_FLAG_BITS.byteMask)
    : 0;

/** Packed per-class optical table uploaded once per program: (f0|-1, microRoughnessAmp, clearcoat, clearcoatRoughness). */
export const ASHFOX_SURFACE_CLASS_UNIFORMS: readonly THREE.Vector4[] = Object.freeze(
  SURFACE_CLASS_OPTICS.map(([x, y, z, w]) => new THREE.Vector4(x, y, z, w)),
);

/** Encodes a terrain layer variation mode into the shader-core bitmask. */
export function terrainVariationToMask(variation?: AshfoxTerrainSurfaceVariation): number {
  return variation && Object.hasOwn(SURFACE_VARIATION_MASK, variation)
    ? SURFACE_VARIATION_MASK[variation]
    : 0;
}

/** Resolves a surface class id to its deterministic index in `ASHFOX_SURFACE_CLASS_UNIFORMS`. */
export function terrainSurfaceClassIndex(surfaceClass?: AshfoxTerrainSurfaceClassId): number {
  if (!surfaceClass || !Object.hasOwn(SURFACE_CLASS_INDEX, surfaceClass)) return 0;
  const idx = SURFACE_CLASS_INDEX[surfaceClass];
  return idx < ASHFOX_SURFACE_CLASS_COUNT ? idx : 0;
}

/**
 * Packs `extras.ashfoxTerrainArray.layers[]` into a fixed-length uniform `vec4` array:
 * `(flags[0..22]: variation|dry:8|snowFree:16|triplanar:32|hasBasin:64|porosity<<7|affinity<<15, classIndex, borderLayer, connectClass)`.
 */
export function packTerrainSurfaceLayerUniforms(
  layers?: readonly AshfoxTerrainSurfaceLayerMeta[],
  hasBasinPotential = false,
): THREE.Vector4[] {
  const packed: THREE.Vector4[] = [];
  const count = layers?.length ?? 0;
  if (count > MAX_ASHFOX_SURFACE_LAYERS)
    throw new Error('Terrain layer limit is ' + MAX_ASHFOX_SURFACE_LAYERS);
  for (let i = 0; i < MAX_ASHFOX_SURFACE_LAYERS; i += 1) {
    if (i < count) {
      const entry = layers![i]!;
      const hasBasin = hasBasinPotential || entry.hasBasinPotential === true;
      const surfaceProps = hasBasin
        ? SURFACE_FLAG_BITS.hasBasinPotential |
          (packUnitByte(entry.porosity) << SURFACE_FLAG_BITS.porosityShift) |
          (packUnitByte(entry.puddleAffinity) << SURFACE_FLAG_BITS.puddleAffinityShift)
        : 0;
      packed.push(
        new THREE.Vector4(
          terrainVariationToMask(entry.variation) |
            (entry.wet ? 0 : SURFACE_FLAG_BITS.dry) |
            (entry.snow ? 0 : SURFACE_FLAG_BITS.snowFree) |
            (entry.triplanar ? SURFACE_FLAG_BITS.triplanar : 0) |
            surfaceProps,
          terrainSurfaceClassIndex(entry.surfaceClass),
          Number.isFinite(entry.borderLayer) ? entry.borderLayer : -1,
          Number.isFinite(entry.connectClass) ? entry.connectClass : 0,
        ),
      );
    } else {
      packed.push(new THREE.Vector4(0, 0, -1, 0));
    }
  }
  return packed;
}
