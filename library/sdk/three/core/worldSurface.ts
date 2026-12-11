import * as THREE from 'three';
import { SURFACE_CLASSES } from '../../spec/surface';
import { ASHFOX_SURFACE_CLASS_COUNT, MAX_ASHFOX_SURFACE_LAYERS } from './adapter';

export type AshfoxTerrainSurfaceVariation = 'rot4' | 'mirror' | 'offset' | 'none';
export type AshfoxTerrainSurfaceClassId = keyof typeof SURFACE_CLASSES;

export interface AshfoxTerrainSurfaceLayerMeta {
  readonly variation: AshfoxTerrainSurfaceVariation;
  readonly surfaceClass: AshfoxTerrainSurfaceClassId;
  readonly borderLayer: number;
  readonly connectClass: number;
  readonly weatheringClass?: string;
}

const SURFACE_CLASS_INDEX: Readonly<Record<AshfoxTerrainSurfaceClassId, number>> = Object.freeze({
  stone: 0,
  brick: 1,
  cobble: 2,
  plaster: 3,
  wood: 4,
  metal: 5,
  glass: 6,
  ceramic_tile: 7,
  soil: 8,
  foliage: 9,
});

const packClassOptics = (spec: {
  readonly f0: number | 'albedo';
  readonly clearcoat: number;
  readonly clearcoatRoughness: number;
  readonly microRoughnessAmp: number;
}): THREE.Vector4 =>
  new THREE.Vector4(
    spec.f0 === 'albedo' ? -1 : spec.f0,
    spec.clearcoat,
    spec.clearcoatRoughness,
    spec.microRoughnessAmp,
  );

/** Packed per-class optical table uploaded once per program: (f0|-1, clearcoat, clearcoatRoughness, microRoughnessAmp). */
export const ASHFOX_SURFACE_CLASS_UNIFORMS: readonly THREE.Vector4[] = Object.freeze([
  packClassOptics(SURFACE_CLASSES.stone),
  packClassOptics(SURFACE_CLASSES.brick),
  packClassOptics(SURFACE_CLASSES.cobble),
  packClassOptics(SURFACE_CLASSES.plaster),
  packClassOptics(SURFACE_CLASSES.wood),
  packClassOptics(SURFACE_CLASSES.metal),
  packClassOptics(SURFACE_CLASSES.glass),
  packClassOptics(SURFACE_CLASSES.ceramic_tile),
  packClassOptics(SURFACE_CLASSES.soil),
  packClassOptics(SURFACE_CLASSES.foliage),
]);

/** Encodes a terrain layer variation mode into the shader-core bitmask (1=rot4, 2=mirror, 4=offset). */
export function terrainVariationToMask(variation?: AshfoxTerrainSurfaceVariation): number {
  if (variation === 'rot4') return 1;
  if (variation === 'mirror') return 2;
  if (variation === 'offset') return 4;
  return 0;
}

/** Resolves a surface class id to its deterministic index in `ASHFOX_SURFACE_CLASS_UNIFORMS`. */
export function terrainSurfaceClassIndex(surfaceClass?: AshfoxTerrainSurfaceClassId): number {
  if (!surfaceClass) return 0;
  const idx = SURFACE_CLASS_INDEX[surfaceClass];
  return idx !== undefined && idx < ASHFOX_SURFACE_CLASS_COUNT ? idx : 0;
}

/**
 * Packs `extras.ashfoxTerrainArray.layers[]` into a fixed-length uniform `vec4` array:
 * `(variationMask, classIndex, borderLayer, connectClass)`.
 */
export function packTerrainSurfaceLayerUniforms(
  layers?: readonly AshfoxTerrainSurfaceLayerMeta[],
): THREE.Vector4[] {
  const packed: THREE.Vector4[] = [];
  const count = Math.min(MAX_ASHFOX_SURFACE_LAYERS, layers?.length ?? 0);
  for (let i = 0; i < MAX_ASHFOX_SURFACE_LAYERS; i += 1) {
    if (i < count) {
      const entry = layers![i]!;
      packed.push(
        new THREE.Vector4(
          terrainVariationToMask(entry.variation),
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
