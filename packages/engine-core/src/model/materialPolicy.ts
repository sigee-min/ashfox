import { getArtDirectionMaterial } from '../../../library/sdk/spec/artDirection';
import { resolveVfxBlendMode } from '../vfx/blendRuntime';
import type { VfxBlendMode } from '../vfx/contract';
import type { TextureAsset } from './texture';

type MaterialAlphaMode = 'OPAQUE' | 'MASK' | 'BLEND';
type MaterialBlendMode = VfxBlendMode;

/**
 * Renderer-neutral material decision for one texture. It is the single authority that both
 * the glTF exporter and the Three.js preview read, so preview captures show what ships.
 * `metallic`/`roughness` are the scalar factors used when no metallic-roughness map exists.
 * `emissiveFactor` is present when the base color texture also drives emission.
 * `color` is present for a material of one linear colour, which draws no map of its texture.
 */
export interface MaterialPolicy {
  readonly alphaMode: MaterialAlphaMode;
  readonly alphaCutoff?: number;
  readonly opacity: number;
  readonly doubleSided: boolean;
  readonly unlit: boolean;
  readonly blendMode?: MaterialBlendMode;
  readonly emissionOnly?: number;
  readonly emissiveFactor?: readonly [number, number, number];
  readonly color?: readonly [number, number, number];
  readonly metallic: number;
  readonly roughness: number;
  readonly normalScale: number;
  readonly pomDepthM?: number;
}

interface MaterialPolicyOptions {
  readonly masked: boolean;
  readonly doubleSided: boolean;
  readonly emissive?: boolean;
}

/** Roughness factor used when a texture declares no PBR roughness. */
const DEFAULT_MATERIAL_ROUGHNESS = 0.88;
/** Alpha cutoff used by every masked (cutout) material. */
const MASK_ALPHA_CUTOFF = 0.5;

const resolveBlendMode = (texture: TextureAsset): MaterialBlendMode | undefined =>
  resolveVfxBlendMode(texture.metadata?.ashfoxBlendMode, texture.renderMode);

const resolveAlphaMode = (
  texture: TextureAsset,
  masked: boolean,
  blendMode: MaterialBlendMode | undefined,
): MaterialAlphaMode => {
  if (masked) return 'MASK';
  const blended =
    blendMode === 'additive' ||
    texture.renderMode === 'additive' ||
    texture.renderMode === 'layered';
  return blended ? 'BLEND' : 'OPAQUE';
};

/** Resolves the shared material policy for a texture placed with the given mask and sidedness. */
export const resolveMaterialPolicy = (
  texture: TextureAsset,
  options: MaterialPolicyOptions,
): MaterialPolicy => {
  const blendMode = resolveBlendMode(texture);
  // Additive light is never shaded: either the render mode or the blend hint makes it unlit.
  const unlit =
    blendMode === 'additive' ||
    texture.renderMode === 'additive' ||
    texture.metadata?.ashfoxUnlit === true;
  const emissive = options.emissive ?? texture.renderMode === 'emissive';
  const alphaMode = resolveAlphaMode(texture, options.masked, blendMode);
  return {
    alphaMode,
    ...(alphaMode === 'MASK' ? { alphaCutoff: MASK_ALPHA_CUTOFF } : {}),
    opacity: 1,
    doubleSided: options.doubleSided,
    unlit,
    ...(blendMode ? { blendMode } : {}),
    ...(texture.emissionOnly ? { emissionOnly: texture.emissionOnly } : {}),
    ...(emissive && !unlit ? { emissiveFactor: [1, 1, 1] as const } : {}),
    metallic: texture.pbr?.metallic ?? 0,
    roughness: texture.pbr?.roughness ?? DEFAULT_MATERIAL_ROUGHNESS,
    normalScale: texture.pbr?.normalScale ?? 1,
    ...(texture.pbr?.pomDepthM ? { pomDepthM: texture.pbr.pomDepthM } : {}),
  };
};

const PANE_GLASS = getArtDirectionMaterial('glass_clear');
const PANE_REFLECTANCE = ((PANE_GLASS.ior - 1) / (PANE_GLASS.ior + 1)) ** 2;
/** Two air-glass Fresnel interfaces at normal incidence (IOR 1.5 -> ~7.84% reflectance). */
const PANE_ALPHA = Number((1 - (1 - PANE_REFLECTANCE) ** 2).toFixed(4));

/**
 * The one law of glass that does not emit, at every distance: clear glass, times the hue of its
 * pane, which is white unless the source states a tint. Single sided, for a pane is a thin box
 * and the alpha already counts both faces.
 */
export const resolvePaneMaterialPolicy = (
  tint: readonly [number, number, number],
): MaterialPolicy => {
  const peak = Math.max(...tint) || 1;
  const [r, g, b] = PANE_GLASS.albedoLinear;
  return {
    alphaMode: 'BLEND',
    opacity: PANE_ALPHA,
    doubleSided: false,
    unlit: false,
    color: [(r * tint[0]) / peak, (g * tint[1]) / peak, (b * tint[2]) / peak],
    metallic: 0,
    roughness: PANE_GLASS.roughness,
    normalScale: 1,
  };
};
