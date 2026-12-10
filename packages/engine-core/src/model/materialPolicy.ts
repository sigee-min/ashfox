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
 */
export interface MaterialPolicy {
  readonly alphaMode: MaterialAlphaMode;
  readonly alphaCutoff?: number;
  readonly opacity: number;
  readonly doubleSided: boolean;
  readonly unlit: boolean;
  readonly blendMode?: MaterialBlendMode;
  readonly emissiveFactor?: readonly [number, number, number];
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
    ...(emissive && !unlit ? { emissiveFactor: [1, 1, 1] as const } : {}),
    metallic: texture.pbr?.metallic ?? 0,
    roughness: texture.pbr?.roughness ?? DEFAULT_MATERIAL_ROUGHNESS,
    normalScale: texture.pbr?.normalScale ?? 1,
    ...(texture.pbr?.pomDepthM ? { pomDepthM: texture.pbr.pomDepthM } : {}),
  };
};
