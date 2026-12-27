import { loadLibraryCatalog } from '@ashfox/asset-build';
import { virtualLibrarySpecifierFromPath } from '@ashfox/engine-core/exports/std';
import { catalogReader } from '../../../../packages/engine-core/src/project/workspace/graph/libraries';
import { capabilityPath } from '../../../../packages/engine-core/src/project/stdlib/defaults';
import { createCameraResolver } from '../../../../packages/engine-core/src/compiler/camera/views';
import { createPresetLookResolver } from '../../../../packages/engine-core/src/compiler/look/resolve';
import type { ResolvedLook } from '../../../../packages/library/sdk/spec/look';
import {
  RENDER_QUALITY,
  type StudioView,
  type ViewOptions,
} from '@ashfox/render-core/observation/contract';

let catalog: ReturnType<typeof loadLibraryCatalog> | undefined;
const readStandard = catalogReader(
  (path: string) => {
    const spec = virtualLibrarySpecifierFromPath(path);
    return spec ? (catalog ??= loadLibraryCatalog()).get(spec) : undefined;
  },
  [{ name: 'std' }],
);

export const presetLook = createPresetLookResolver('preview.ashfox', readStandard);

export const validateStudioPresets = (look?: string, camera?: string) => {
  if (look) presetLook(look);
  if (camera) {
    const file = capabilityPath(readStandard, 'camera', 'preview.ashfox');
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
