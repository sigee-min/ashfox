export {
  createViewportHost,
  getViewportLifecycleStats,
  runWithSharedRenderer,
} from './viewer/viewportHost';
export { disposeGlbTree } from './glbLoad';
export { groundContactY, createStudioEnvironment } from './viewportEnvironment';

export * from './viewer/assetViewer';
export { loadModelGlbScene, type ModelEquipmentInput, type ModelGlbMetaOptions } from './glbModel';
export { buildStructureScene } from './glbStruct';
export { loadVfxGlbScene } from './glbVfx';
export { mountDevViewer } from './devViewer';
export {
  applyAshfoxLoop,
  isAshfoxLoopClip,
  prepareAshfoxTemplate,
} from '../../../packages/library/sdk/three/adapters/v185';
export type { DevDiagnostic, DevEntryRef, DevViewerState } from './devViewer/contract';

import { virtualLibrarySpecifierFromPath } from '@ashfox/engine-core/exports/std';
import { catalogReader } from '../../engine-core/src/project/workspace/graph/libraries';
import { createPresetLookResolver } from '../../engine-core/src/compiler/look/resolve';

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
