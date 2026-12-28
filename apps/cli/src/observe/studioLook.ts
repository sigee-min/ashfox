import { libraryPackages, sourceReader } from '@ashfox/engine-core/exports/nonWorld';
import { loadLibraryCatalog, type Snapshot } from '@ashfox/asset-build';
import { createStudioPresets } from '@ashfox/render-core/build';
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
export const studioPresets = createStudioPresets(() => (catalog ??= loadLibraryCatalog()));
export const { presetLook } = studioPresets;

type StudioSource = Pick<Snapshot, 'files' | 'config'>;
export const resolveStudioPresets = (
  { files, config }: StudioSource,
  requester: string,
  look?: string,
  camera?: string,
) => {
  if (!look && !camera) return;
  const byPath = new Map(files.map((f) => [f.path, f]));
  const read = sourceReader(byPath, libraryPackages(config, byPath.keys()));
  if (camera) {
    const file = capabilityPath(read, 'camera', requester);
    createCameraResolver(read(file), file).resolve('model', 0, { preset: camera });
  }
  if (look) return createPresetLookResolver(requester, read)(look);
};

export const captureStudio = (v: ViewOptions, asset: ResolvedLook): StudioView['studio'] => {
  const look = v.resolvedLook ?? asset;
  return {
    look,
    quality: v.quality ?? RENDER_QUALITY,
    backdrop: v.background === 'environment' ? 'sky' : 'neutral',
  };
};
