import { loadBundledStdLibrary } from '@ashfox/asset-build';
import { virtualLibrarySpecifierFromPath } from '@ashfox/engine-core/exports/std';
import { resolveLook } from '../../../../packages/engine-core/src/compiler/look/resolve';
import type { LookPresetId, ResolvedLook } from '../../../../packages/library/sdk/spec/look';
import {
  RENDER_QUALITY,
  type StudioView,
  type ViewOptions,
} from '@ashfox/render-core/observation/contract';

export const presetLook = (id: LookPresetId): ResolvedLook => {
  const library = loadBundledStdLibrary();
  return resolveLook(id, 'preview.ashfox', (path) => {
    const spec = virtualLibrarySpecifierFromPath(path);
    return spec ? library.get(spec) : undefined;
  }).look;
};

export const captureStudio = (v: ViewOptions, asset: ResolvedLook): StudioView['studio'] => {
  const look = v.look ? presetLook(v.look) : asset;
  return {
    look,
    quality: v.quality ?? RENDER_QUALITY,
    backdrop: v.background === 'environment' ? 'sky' : 'neutral',
  };
};
