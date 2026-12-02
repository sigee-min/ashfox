import { evaluateStructureQuality } from '../audit/structure/evaluate';
import {
  compileDirectoryWorkspace as compileDir,
  type DirectoryCompilation,
} from '../compiler/directory/compile';
import type { DirectoryFile } from '../project/directory/contract';

export {
  ASHFOX_LOCK_FORMAT,
  ASHFOX_MODEL_GRAMMAR,
  ASHFOX_PACKAGE_FORMAT,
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
  type AssetEntry,
  type AuthoredAssetWorkspace,
  type LockedPackage,
  type PackageManifest,
  type Sha256Digest,
  type WorkspaceChangeSet,
  type WorkspaceDiagnostic,
  type WorkspaceEntrySelector,
  type WorkspaceFile,
  type WorkspaceLock,
  type WorkspaceManifest,
  type WorkspacePackage,
} from '../project/workspace';
export {
  collectModelCueTarget,
  validateWorkspaceCueLinks,
  type WorkspaceCueLinkInput,
  type WorkspaceCueModelTarget,
  type WorkspaceCueRecord,
} from '../project/workspace';
export {
  compileAssetWorkspaceEntry,
  type CompileAssetWorkspaceDetailedResult,
  type CompileAssetWorkspaceEntryResult,
} from '../compiler/program/asset/compile';
export type {
  AssetAuthoringTelemetry,
  ChartAuthoringTelemetry,
  TextureAuthoringTelemetry,
} from '../compiler/program/asset/texture/telemetry';
export {
  applyWorkspaceChangeSet,
  type ApplyWorkspaceChangeSetResult,
} from '../compiler/program/asset/workspaceChange';
export {
  elaborateModelVariants,
  type ElaboratedVariantSource,
} from '../project/program/asset/variants';
export type { AssetBuildIdentity, AssetProject, AssetProjectIdentitySeed } from '../project/asset';
export {
  compiledModelToProjectDocument,
  type CompiledModelDocumentOptions,
} from '../project/create';
export {
  isAssetProjectAuthorityValid,
  openAssetProject,
  type OpenAssetProjectInput,
  type OpenAssetProjectResult,
} from '../commands/workspace/open';
export {
  ASHFOX_WORKSPACE_FILE_CONTENT_TYPE,
  ASHFOX_WORKSPACE_FILE_EXTENSION,
  readWorkspaceFile,
  writeWorkspaceFile,
  type ReadWorkspaceFileOptions,
  type ReadWorkspaceFileResult,
  type WorkspaceFileInput,
  type WriteWorkspaceFileResult,
} from '../project/container';
export { sha256ByteDigest, sha256Digest } from '../provenance/digest';
export { effectivelyVisibleSceneNodeIds, isSceneNodeEffectivelyVisible } from '../sceneVisibility';
export {
  PROJECT_SIGNED_VIEWS,
  projectSignedViewFrame,
  projectWorldBasis,
  type ProjectAxisVector,
  type ProjectSignedView,
  type ProjectViewFrame,
} from '../project/frame';
export { assertProjectDocument } from '../validation/project/assert';
export { validateProjectDocument } from '../validation/project/validate';
export {
  ProjectInvariantError,
  type InvariantFinding,
  type ValidationReport,
} from '../validation/contract';
export {
  CANONICAL_IDLE_CLIP_NAME,
  evaluateProductionReadiness,
  type ProductionReadinessCode,
  type ProductionReadinessCounts,
  type ProductionReadinessFinding,
  type ProductionReadinessReport,
} from '../readiness';
export { inspectNativeSource } from '../project/directory/source';
export {
  readDirectoryWorkspace,
  isDirectorySource,
  matchDirectoryPattern,
} from '../project/directory/read';
export {
  defaultOutputsForKind,
  validateAssetDeclarations,
  type AssetDeclarations,
  type DeclaredAssetKind,
  type DeclaredOutputFormat,
  type DeclaredOutputSpec,
  type DeclaredPreviewSpec,
} from '../project/directory/declarations';
export const compileDirectoryWorkspace = (
  configuration: string,
  files: readonly DirectoryFile[],
  virtualLibraries?: ReadonlyMap<string, string>,
): DirectoryCompilation =>
  compileDir(configuration, files, evaluateStructureQuality, true, virtualLibraries);
export type {
  DirectoryExport,
  DirectoryWorkspace,
  DirectoryFile,
} from '../project/directory/contract';
export type { DirectoryCompilation, DirectoryProduct } from '../compiler/directory/compile';
export { prepareDirectorySound } from '../compiler/directory/sound';
export type { JavaResourcePack, GameAssetPack, DirectoryPack } from '../project/directory/pack';
export {
  STD_LIBRARY_PREFIX,
  STD_LOGICAL_ROOT,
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
  type VirtualFileLookup,
  type VirtualLibraryDescriptor,
  type VirtualLibraryDomain,
  type VirtualLibrarySearchMatch,
  type VirtualLibrarySearchOptions,
  type VirtualModuleDescription,
  type VirtualModuleExport,
  type VirtualModuleParam,
} from '../project/stdlib';
export type { SourceDiagnostic, SourcePosition, SourceSpan } from '../project/source/contract';
export {
  ASHFOX_UNITS,
  damerauLevenshtein,
  docsHint,
  formatDidYouMean,
  suggestClosest,
  suggestUnit,
  toSnakeCaseTrap,
  withSuggestion,
} from '../project/source/suggest';
export { collectInspectRefs, type SourceInspectRef } from '../project/source/inspect';
