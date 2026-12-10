/** VFX blend modes every engine runtime resolves. */
export type VfxRuntimeBlendMode = 'additive' | 'blend' | 'premul';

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

export const VFX_RUNTIME_BLEND: Readonly<Record<VfxRuntimeBlendMode, VfxRuntimeBlend>> =
  Object.freeze({
    additive: Object.freeze({
      three: 'AdditiveBlending',
      godot: 'BLEND_MODE_ADD',
      unityDst: 'One',
    } as const),
    blend: Object.freeze({
      three: 'NormalBlending',
      godot: 'BLEND_MODE_MIX',
      unityDst: 'OneMinusSrcAlpha',
    } as const),
    premul: Object.freeze({
      three: 'NormalBlending',
      godot: 'BLEND_MODE_MIX',
      unityDst: 'OneMinusSrcAlpha',
    } as const),
  });
