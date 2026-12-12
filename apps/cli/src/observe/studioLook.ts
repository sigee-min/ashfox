import { loadBundledStdLibrary } from '@ashfox/asset-build';
import { virtualLibrarySpecifierFromPath } from '@ashfox/engine-core/exports/std';
import { resolveLook } from '../../../../packages/engine-core/src/compiler/look/resolve';
import type { LookPresetId, ResolvedLook } from '../../../../packages/library/sdk/spec/look';
import type { StudioView, ViewOptions } from '@ashfox/render-core/observation/contract';

type Environment = ViewOptions['environment'];
const PRESETS = {
  day: 'sunlit_voxel',
  evening: 'golden_hour',
  night: 'moonlit_lantern',
} as const satisfies Record<Exclude<Environment, 'studio'>, LookPresetId>;

export const presetLook = (id: keyof typeof PRESETS): ResolvedLook => {
  const library = loadBundledStdLibrary();
  return resolveLook(PRESETS[id], 'preview.ashfox', (path) => {
    const spec = virtualLibrarySpecifierFromPath(path);
    return spec ? library.get(spec) : undefined;
  }).look;
};

export const captureStudio = (v: ViewOptions, asset: ResolvedLook): StudioView['studio'] => {
  const environment = v.environment === 'studio' && v.sheet === 'exterior' ? 'day' : v.environment;
  const look = environment === 'studio' ? asset : presetLook(environment);
  return { look, quality: 'high', backdrop: v.background === 'environment' ? 'sky' : 'neutral' };
};
