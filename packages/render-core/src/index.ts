export { buildStandardMaterial } from './sceneMaterials';
export { compileRenderModelGlb } from './glbModel';
export { mountDevViewer } from './devViewer';
export { createEntryIntent } from './devViewer/intent';
export { applyAshfoxLoop, isAshfoxLoopClip, prepareAshfoxScene } from './glbPrepare';
export {
  computeRenderedSceneBounds,
  framePerspectiveOptically,
  type OpticalFrameOptions,
  type OpticalFrameResult,
  type SceneBoundsOptions,
} from './bounds';
export type { DevDiagnostic, DevEntryRef, DevViewerState } from './devViewer/contract';
export {
  clipAnimatedScaleNodeNames,
  collectGltfExpressionVariants,
  resetGltfExpressionVariants,
  resetUnanimatedExpressionVariants,
  resolveGltfExpressionVariant,
} from './expressionPose';
export { createVfxThreeGroup, evaluateVfxThreeGroup } from './vfxRender';
export { registerSharedTextures, sharedTexturePlugin } from './sharedTextures';
export { msftLodPlugin, registerMsftLod } from './msftLod';
export {
  MAX_CACHE_BYTES,
  clearGlbCache,
  fetchGlbBuffer,
  getGlbCacheStats,
  loadGlbFromCache,
} from './glbCache';
export { createLodController, type LodController, type LodState } from './lodController';
export { bindWorldRootPom } from './worldWaterPom';
