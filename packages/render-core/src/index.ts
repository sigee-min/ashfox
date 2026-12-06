export { compileRenderModelGlb, loadModelGlbScene } from './glbModel';
export { buildStructureScene, type StructureObservationPayload } from './glbStruct';
export { loadVfxGlbScene, type VfxGlbHandle, type VfxObservationPayload } from './glbVfx';
export { frameStructureShadows } from './structStage';
export { mountDevViewer } from './devViewer';
export { createEntryIntent } from './devViewer/intent';
export {
  applyAshfoxLoop,
  isAshfoxLoopClip,
  prepareAshfoxTemplate,
  prepareAshfoxTemplate as prepareAshfoxScene,
} from '../../../library/sdk/three/v185/glbPrepare';
export {
  computeRenderedSceneBounds,
  framePerspectiveOptically,
  type OpticalFrameOptions,
  type OpticalFrameResult,
  type SceneBoundsOptions,
} from '../../../library/sdk/three/v185/bounds';
export type { DevDiagnostic, DevEntryRef, DevViewerState } from './devViewer/contract';
export {
  clipAnimatedScaleNodeNames,
  collectGltfExpressionVariants,
  resetGltfExpressionVariants,
  resetUnanimatedExpressionVariants,
  resolveGltfExpressionVariant,
} from './expressionPose';
export {
  registerSharedTextures,
  sharedTexturePlugin,
} from '../../../library/sdk/three/v185/assets';
export {
  MAX_CACHE_BYTES,
  clearGlbCache,
  fetchGlbBuffer,
  getGlbCacheStats,
  loadGlbFromCache,
} from './glbCache';
export { createLodController, type LodController, type LodState } from './lodController';
export { bindWorldRootPom } from '../../../library/sdk/three/v185/worldWaterPom';
