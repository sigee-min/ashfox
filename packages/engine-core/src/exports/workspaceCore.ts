export { computeDirectoryBuildIdentity } from '../compiler/directory/compileCore';
export {
  assertSourceBudget,
  declaredFiles,
  MAX_STD_FILES,
  MAX_WORKSPACE_FILES,
  MAX_WORKSPACE_SOURCE_BYTES,
} from '../compiler/directory/checks';
export { validateDirectoryModelGraph } from '../compiler/directory/models';
export {
  ASHFOX_LOCK_FORMAT,
  ASHFOX_LOCK_VERSION,
  ASHFOX_PACKAGE_FORMAT,
  ASHFOX_PACKAGE_VERSION,
  ASHFOX_WORKSPACE_COMPILER_FINGERPRINT,
  ASHFOX_WORKSPACE_FORMAT,
  ASHFOX_WORKSPACE_VERSION,
  computePackageContentHash,
  computePackageInterfaceHash,
  computePackageManifestHash,
  computeSourceContentHash,
  computeWorkspaceHash,
  readWorkspaceLock,
  readWorkspaceManifest,
  resolveWorkspaceEntry,
  type AuthoredAssetWorkspace,
  type LockedPackage,
  type Sha256Digest,
  type WorkspaceDiagnostic,
  type WorkspaceEntrySelector,
  type WorkspaceFile,
  type WorkspaceManifest,
  type WorkspacePackage,
} from '../project/workspace';
export {
  collectModelCueTarget,
  validateDirectoryCueLinks,
  type WorkspaceCueModelTarget,
} from '../project/workspace';
export { projectLocalWorkspaceLock } from '../project/workspace/seal';
export { compileAssetWorkspaceEntry } from '../compiler/program/asset/compile';
export {
  elaborateModelVariants,
  type ElaboratedVariantSource,
} from '../project/program/asset/variants';
export type { AssetProject } from '../project/asset';
export { compiledModelToProjectDocument } from '../project/create';
export { openAssetProject, openCompiledModelProject } from '../commands/workspace/open';
export { registerSha256ByteHasher, sha256ByteDigest, sha256Digest } from '../provenance/digest';
export { effectivelyVisibleSceneNodeIds, isSceneNodeEffectivelyVisible } from '../sceneVisibility';
export {
  projectSignedViewFrame,
  type ProjectAxisVector,
  type ProjectSignedView,
} from '../project/frame';
export { validateProjectDocument } from '../validation/project/validate';
export { type InvariantFinding } from '../validation/contract';
export { CANONICAL_IDLE_CLIP_NAME } from '../../../library/sdk/language/motion';
export { inspectNativeSource, type NativeSourceMetadata } from '../project/directory/source';
export {
  canonicalSourceNewlines,
  isSourcePath,
  isSourceGlob,
  isDeliveryPath,
} from '../project/workspace/path';
export {
  readDirectoryWorkspace,
  isDirectorySource,
  matchDirectoryPattern,
} from '../project/directory/read';
export {
  previewRequestFailure,
  validateAssetDeclarations,
  type AssetDeclarations,
  type DeclaredOutputSpec,
} from '../project/directory/declarations';
export {
  validateCapturePreview,
  type DeclaredAssetKind,
  type DeclaredPreviewSpec,
} from '../project/directory/previewDecl';
export {
  MODEL_BUILD_PREVIEW_CONTRACT,
  isModelBuildCamera,
  validateModelBuildPreview,
} from '../project/directory/buildPreview';
export { validateWorkspaceLayout } from '../project/directory/layoutGraph';
export {
  entryBucketViolation,
  moduleOnlyViolation,
  sharedModuleViolation,
  sourceRootViolation,
  type CanonicalLayoutViolation,
} from '../project/directory/canonicalLayout';
export {
  collectEntryClosure,
  entrySourceImports,
  workspaceEntryDeclarations,
  joinPackagePath,
  resolvePackageImport,
  resolveWorkspaceImport,
} from '../project/directory/closure';
export {
  buildStandaloneWorkspace,
  sliceWorkspace,
  withStandardAssets,
  type SliceWorkspaceOptions,
  type StandaloneWorkspaceOptions,
  type WorkspaceSliceResult,
} from '../project/directory/slice';
export { supportsDeliveryFormat, type DeliveryTargetOptions } from '../project/directory/delivery';
export type {
  DirectoryExport,
  DirectoryWorkspace,
  DirectoryFile,
} from '../project/directory/contract';
export {
  DEFAULT_ASHFOX_SETTINGS,
  SETTINGS_DESCRIPTORS,
  SettingsInputError,
  hasSettingsOverride,
  mergeSettingsOverrides,
  resolveSettings,
  resolveSettingsValue,
  validateSettingsLayer,
  type AshfoxAuditSettings,
  type AshfoxBlockSettings,
  type AshfoxSettings,
  type AshfoxSettingsOverride,
  type AshfoxWaterSettings,
  type BlockTilePx,
  type DeepPartial,
  type SettingsDescriptor,
} from '../settings';
export { prepareDirectorySound } from '../compiler/directory/sound';
export type { JavaResourcePack, GameAssetPack, DirectoryPack } from '../project/directory/pack';
export {
  buildStdPackageEntry,
  describeVirtualModule,
  extractSourceImports,
  filterVirtualLibraries,
  isStdLibraryLogicalPath,
  isVirtualLibrarySpecifier,
  listVirtualLibraries,
  mergeVirtualLibraryFiles,
  resolveImportPath,
  resolveSourceImport,
  searchVirtualLibraries,
  virtualLibraryLogicalPath,
  virtualLibrarySpecifierFromPath,
  type VirtualLibrarySearchMatch,
  type VirtualModuleDescription,
} from '../project/stdlib';
export type { SourceSpan } from '../project/source/contract';
export {
  SourceFailureError,
  sourceFailures,
  workspaceFailures,
  type SourceFailure,
  type SourceLocation,
} from '../project/source/failure';
export { assertSoundWorkspaceBudget, hookSourceFailure } from '../compiler/directory/hooks';

export { collectInspectRefs } from '../project/source/inspect';
