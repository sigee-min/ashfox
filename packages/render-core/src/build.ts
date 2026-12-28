import { catalogReader, createPresetLookResolver } from '@ashfox/engine-core';
import { virtualLibrarySpecifierFromPath } from '@ashfox/engine-core/exports/std';

/** Resolve standard studio looks at build time. Authored GLB extras take precedence. */
export const createStudioPresets = (catalog: () => ReadonlyMap<string, string>) => {
  const read = catalogReader(
    (file) => {
      const spec = virtualLibrarySpecifierFromPath(file);
      return spec ? catalog().get(spec) : undefined;
    },
    [{ name: 'std' }],
  );
  const presetLook = createPresetLookResolver('preview.ashfox', read);
  return {
    presetLook,
    get model() {
      return presetLook('sunlit_voxel');
    },
    get vfx() {
      return presetLook('moonlit_lantern');
    },
  };
};
