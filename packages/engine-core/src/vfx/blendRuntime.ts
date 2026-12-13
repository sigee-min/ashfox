import { VFX_RUNTIME_BLEND } from '../../../../packages/library/sdk/spec/vfx';
import type { VfxBlendMode } from './contract';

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
