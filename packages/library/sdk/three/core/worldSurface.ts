import * as THREE from 'three';
import {
  MAX_SURFACE_FAMILIES,
  isSurfaceFamily,
  surfaceFamilyKey,
  SURFACE_RESPONSE,
  type SurfaceResponse,
  SURFACE_FLAG_BITS,
  SURFACE_VARIATION_MASK,
  type SurfaceFamily,
  type SurfaceVariation,
} from '../../spec/surface';
import { MAX_ASHFOX_SURFACE_LAYERS } from './adapter';

export type AshfoxTerrainSurfaceVariation = SurfaceVariation;

export interface AshfoxTerrainSurfaceLayerMeta extends Partial<SurfaceResponse> {
  readonly wet: boolean;
  readonly snow: boolean;
  readonly triplanar: boolean;
  readonly variation: AshfoxTerrainSurfaceVariation;
  readonly family: SurfaceFamily;
  readonly borderLayer: number;
  readonly patternScale?: number;
  readonly porosity?: number;
  readonly translucency?: number;
}

const packUnit = (value: number | undefined, scale: number): number =>
  typeof value === 'number' && Number.isFinite(value)
    ? Math.round(Math.max(0, Math.min(1, value)) * scale)
    : 0;

/** Encodes a terrain layer variation mode into the shader-core bitmask. */
export function terrainVariationToMask(variation?: AshfoxTerrainSurfaceVariation): number {
  return variation && Object.hasOwn(SURFACE_VARIATION_MASK, variation)
    ? SURFACE_VARIATION_MASK[variation]
    : 0;
}

/**
 * Packs the layers of an atlas or a named array into a fixed-length uniform `vec4` array:
 * `(flags, classIndex, borderLayer, patternScale)`. The low 14 bits hold the surface flags.
 * The remaining ten exact integer bits of a float32 hold leaf transmission in thousandths.
 */
export function packTerrainSurfaceLayerUniforms(
  layers: readonly AshfoxTerrainSurfaceLayerMeta[] | undefined,
) {
  if (!layers?.length) throw new Error('Missing terrain surface layers');
  const families: SurfaceFamily[] = [];
  const optics: THREE.Vector4[] = [];
  const indices = new Map<string, number>();
  const packed: THREE.Vector4[] = [];
  const count = layers.length;
  if (count > MAX_ASHFOX_SURFACE_LAYERS)
    throw new Error('Terrain layer limit is ' + MAX_ASHFOX_SURFACE_LAYERS);
  for (let i = 0; i < count; i++) {
    const entry = layers[i]!;
    const f = entry.family;
    if (!isSurfaceFamily(f)) throw new Error('Invalid material family at layer ' + i);
    const identity = surfaceFamilyKey(f);
    let index = indices.get(identity);
    if (index === undefined) {
      if (families.length === MAX_SURFACE_FAMILIES) throw new Error('Too many surface families');
      index = families.length;
      indices.set(identity, index);
      families.push(f);
      optics.push(
        new THREE.Vector4(
          f.f0 === 'albedo' ? -1 : f.f0,
          f.microRoughnessAmp,
          f.clearcoat,
          f.clearcoatRoughness,
        ),
      );
    }
    const surfaceProps =
      (packUnit(entry.porosity, SURFACE_FLAG_BITS.byteMask) << SURFACE_FLAG_BITS.porosityShift) |
      (packUnit(entry.translucency, 1000) << 14);
    packed.push(
      new THREE.Vector4(
        terrainVariationToMask(entry.variation) |
          (entry.wet ? 0 : SURFACE_FLAG_BITS.dry) |
          (entry.snow ? 0 : SURFACE_FLAG_BITS.snowFree) |
          (entry.triplanar ? SURFACE_FLAG_BITS.triplanar : 0) |
          surfaceProps,
        index,
        Number.isFinite(entry.borderLayer) ? entry.borderLayer : -1,
        entry.patternScale ?? 1,
      ),
    );
  }
  while (packed.length < MAX_ASHFOX_SURFACE_LAYERS) packed.push(new THREE.Vector4(0, 0, -1, 0));
  return { packed, families, optics, key: JSON.stringify([...indices.keys()]) };
}

/** Two vec4 rows per surface. The post pass reads the same rows from its material texture. */
export function packSurfaceResponse(
  layers: readonly Partial<SurfaceResponse>[] | undefined,
  count: number,
) {
  const data = new Float32Array(count * 8);
  for (let i = 0; i < count; i++) {
    const v = { ...SURFACE_RESPONSE, ...layers?.[i] };
    data.set(
      [
        v.reliefSteps,
        v.reliefFadeStartM,
        v.reliefFadeEndM,
        v.wallCoating,
        v.patchScaleM,
        v.fillThreshold,
        v.wetDarkening,
        v.wetRoughnessFloor,
      ],
      i * 8,
    );
  }
  return data;
}
