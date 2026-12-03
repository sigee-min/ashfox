import type { VfxBlendMode } from './contract';

/**
 * Runtime blend state per VFX blend mode: the single table the render-core preview and every
 * generated SDK (three, Godot, Unity) read. Texels are straight alpha (`encodeVfxCoverageAlpha`),
 * so each runtime multiplies by alpha exactly once and never enables a premultiplied path; a
 * `premul` element therefore composites like `blend` once its texels are decoded.
 */
export interface VfxRuntimeBlend {
  readonly three: 'AdditiveBlending' | 'NormalBlending';
  readonly godot: 'BLEND_MODE_ADD' | 'BLEND_MODE_MIX';
  readonly unityDst: 'One' | 'OneMinusSrcAlpha';
}

export const VFX_RUNTIME_BLEND: Readonly<Record<VfxBlendMode, VfxRuntimeBlend>> = Object.freeze({
  additive: Object.freeze({ three: 'AdditiveBlending', godot: 'BLEND_MODE_ADD', unityDst: 'One' }),
  blend: Object.freeze({
    three: 'NormalBlending',
    godot: 'BLEND_MODE_MIX',
    unityDst: 'OneMinusSrcAlpha',
  }),
  premul: Object.freeze({
    three: 'NormalBlending',
    godot: 'BLEND_MODE_MIX',
    unityDst: 'OneMinusSrcAlpha',
  }),
});

/**
 * The VFX blend mode a texture declares: its `ashfoxBlendMode` metadata, else `additive` for an
 * additive render mode. glTF material export and the render-core preview both read this, then
 * `VFX_RUNTIME_BLEND` for the runtime state, so no consumer keeps its own mapping.
 */
export const resolveVfxBlendMode = (
  metadataBlendMode: unknown,
  renderMode: string | undefined,
): VfxBlendMode | undefined => {
  if (
    typeof metadataBlendMode === 'string' &&
    Object.hasOwn(VFX_RUNTIME_BLEND, metadataBlendMode)
  ) {
    return metadataBlendMode as VfxBlendMode;
  }
  return renderMode === 'additive' ? 'additive' : undefined;
};

/** glTF material-name prefixes SDKs use to map `.vfx.json` layers onto imported materials. */
export const VFX_ELEMENT_MATERIAL_PREFIX = 'vfx_';
export const VFX_BURST_MATERIAL_PREFIX = 'vfx_burst_';
