import { loadBundledStdLibrary } from '@ashfox/asset-build';
import { virtualLibrarySpecifierFromPath } from '@ashfox/engine-core/exports/std';
import { standardPath } from '../../../../packages/engine-core/src/project/stdlib/defaults';
import { createCameraResolver } from '../../../../packages/engine-core/src/compiler/camera/resolve';
import { createPresetLookResolver } from '../../../../packages/engine-core/src/compiler/look/resolve';
import type { ResolvedLook } from '../../../../packages/library/sdk/spec/look';
import {
  RENDER_QUALITY,
  type StudioView,
  type ViewOptions,
} from '@ashfox/render-core/observation/contract';

const readStandard = (path: string) => {
  const spec = virtualLibrarySpecifierFromPath(path);
  return spec ? loadBundledStdLibrary().get(spec) : undefined;
};

export const presetLook = createPresetLookResolver('preview.ashfox', readStandard);

export const validateStudioPresets = (look?: string, camera?: string) => {
  if (look) presetLook(look);
  if (camera) {
    const file = standardPath(readStandard, 'camera');
    createCameraResolver(readStandard(file), file).resolve('model', 0, { preset: camera });
  }
};

export const captureStudio = (v: ViewOptions, asset: ResolvedLook): StudioView['studio'] => {
  const look = v.look ? presetLook(v.look) : asset;
  return {
    look,
    quality: v.quality ?? RENDER_QUALITY,
    backdrop: v.background === 'environment' ? 'sky' : 'neutral',
  };
};
