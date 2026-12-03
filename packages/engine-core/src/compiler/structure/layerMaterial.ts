import { resolveMaterialPolicy, type MaterialPolicy } from '../../model/materialPolicy';
import type { TextureAsset } from '../../model/texture';
import type { StructureBakedBatch } from './contract';

type StructureMaterialLayer = StructureBakedBatch['layer'];

/** Base-color alpha factor of the blended structure layers. */
const BLENDED_LAYER_OPACITY: Readonly<Partial<Record<StructureMaterialLayer, number>>> = {
  translucent: 0.45,
  sun_shaft: 0.35,
};

/**
 * Single per-layer structure material descriptor. The glTF exporter (every LOD tier) and the
 * render-core structure preview both read it, so layer opacity, masking, sidedness, emission
 * and the unlit/additive policy cannot drift between preview and export.
 */
export const resolveStructureLayerMaterial = (
  layer: StructureMaterialLayer,
  texture: TextureAsset,
): MaterialPolicy => {
  const masked = layer === 'cutout' || (layer === 'emissive' && texture.renderSides === 'double');
  const opacity = BLENDED_LAYER_OPACITY[layer];
  const base = resolveMaterialPolicy(texture, {
    masked,
    doubleSided: masked || opacity !== undefined || texture.renderSides === 'double',
    emissive: layer === 'emissive' || texture.renderMode === 'emissive',
  });
  if (opacity === undefined) return base;
  if (layer !== 'sun_shaft') return { ...base, alphaMode: 'BLEND', opacity };
  return {
    alphaMode: 'BLEND',
    opacity,
    doubleSided: base.doubleSided,
    unlit: true,
    blendMode: 'additive',
    metallic: base.metallic,
    roughness: base.roughness,
    normalScale: base.normalScale,
  };
};
