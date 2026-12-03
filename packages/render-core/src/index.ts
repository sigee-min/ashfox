export { projectToThreeScene } from './projection';
export { buildStandardMaterial, type TextureResource } from './sceneMaterials';
export { mountDevViewer } from './devViewer';
export type { DevDiagnostic, DevInspectRef, DevViewerState } from './devViewer/contract';
export { applyAnimationPose } from './animationPose';
export {
  clipAnimatedScaleNodeNames,
  collectGltfExpressionVariants,
  resetGltfExpressionVariants,
  resetUnanimatedExpressionVariants,
  resolveGltfExpressionVariant,
  type GltfExpressionVariantTarget,
} from './expressionPose';
export { applyCameraPreset, applySignedProjectViewPreset } from './cameraPresets';
export {
  STUDIO_ENVIRONMENT_INTENSITY,
  STUDIO_LIGHTING_PROFILE,
  STUDIO_RENDERER_CONFIG,
  addViewportLighting,
  configureStudioRendererTone,
} from './viewportEnvironment';
export * from './captureSurface';
export { createVfxThreeGroup, evaluateVfxThreeGroup, type VfxSceneState } from './vfxRender';
export type { ProjectAssets, ProjectAsset } from './assets';
export {
  createAshfoxLod,
  updateAshfoxLodWithHysteresis,
  type AshfoxLodMetadata,
  type AshfoxLodState,
  type CreateAshfoxLodOptions,
} from './lodLoader';
