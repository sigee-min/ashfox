import { attachPreviewCameras } from '../camera/views';
import {
  validateAssetDeclarations,
  type AssetDeclarations,
} from '../../project/directory/declarations';
import type { DirectoryFile, DirectoryWorkspace } from '../../project/directory/contract';
import type { WorkspaceEntrySelector } from '../../project/workspace';
import type { WorldSourceUnit } from '../../project/world';
import type { AshfoxSettingsOverride } from '../../settings';
import type { WorldProduct } from '../world';
import type { StructureAuditEvaluator } from '../structure/contract';
import type { DirectoryEntry } from './checks';
import {
  compileDirectoryCore,
  computeDirectoryBuildIdentity,
  entryTopKind,
  prepareWorkspaceInputs,
  type DirectoryCompilationOf,
  type DirectoryWorldExtension,
} from './compileCore';
import {
  compileFailure,
  type DirectoryDiagnostic,
  type DomainCompileContext,
  type DomainCompiledOutcome,
  type EntryProductBase,
  type NonWorldDirectoryProduct,
} from './registry';
import { attachDirectoryWorldModels, prepareDirectoryWorld } from './world';
import { attachSingleWorldPropModels } from './worldProps';

export { computeDirectoryBuildIdentity };

type WorldDirectoryProduct = EntryProductBase & {
  readonly kind: 'world';
  readonly world: WorldProduct;
};

export type DirectoryProduct = NonWorldDirectoryProduct | WorldDirectoryProduct;

type DirectoryCompilation = DirectoryCompilationOf<DirectoryProduct>;
type DirectoryFailure = {
  readonly ok: false;
  readonly diagnostics: readonly DirectoryDiagnostic[];
};

const compileWorldDomain = (
  entry: DirectoryEntry,
  ctx: DomainCompileContext,
): DomainCompiledOutcome<DirectoryProduct> => {
  const compiled = prepareDirectoryWorld(ctx.filesByPath, entry.path, ctx.packages, ctx.settings);
  return {
    ok: true,
    id: compiled.world.id,
    outputs: compiled.unit.outputs,
    previews: compiled.unit.previews,
    cameraViews: compiled.world.cameraViews,
    nonModelPaths: compiled.paths,
    toProduct: (selector, sourcePath, declarations) => ({
      kind: 'world',
      entry: selector,
      sourcePath,
      world: compiled.world,
      declarations,
    }),
  };
};

const WORLD_EXTENSION: DirectoryWorldExtension<WorldDirectoryProduct> = {
  compiler: { kind: 'world', compile: compileWorldDomain },
  attachModels: attachDirectoryWorldModels,
};

type PreparedWorldWorkspace =
  | {
      readonly ok: true;
      readonly config: DirectoryWorkspace;
      readonly entry: WorkspaceEntrySelector;
      readonly sourcePath: string;
      readonly declarations: AssetDeclarations;
      readonly unit: WorldSourceUnit;
      readonly world: WorldProduct;
    }
  | DirectoryFailure;

export const prepareWorldWorkspaceEntry = (
  configuration: string,
  files: readonly DirectoryFile[],
  virtualLibraries?: ReadonlyMap<string, string>,
  settings?: AshfoxSettingsOverride,
): PreparedWorldWorkspace => {
  try {
    const prep = prepareWorkspaceInputs(configuration, files, false, virtualLibraries, settings);
    if (prep.failure) return prep.failure;
    const { config, effectiveSettings, effectiveFiles, filesByPath, entries } = prep;
    const target = entries[0]!;
    if (entries.length !== 1 || entryTopKind(target.path, filesByPath) !== 'world') {
      throw new Error('Expected single world workspace entry');
    }
    const prepared = prepareDirectoryWorld(
      filesByPath,
      target.path,
      config.packages,
      effectiveSettings,
    );
    if (prepared.unit.id !== target.entry.entryName) {
      throw new Error(`Entry name must match world id: ${target.path}`);
    }
    const world = attachSingleWorldPropModels(config, effectiveFiles, filesByPath, prepared.world);
    const declarations = attachPreviewCameras(
      validateAssetDeclarations(
        'world',
        prepared.unit.outputs,
        prepared.unit.previews,
        target.path,
      ),
      world.cameraViews,
    );
    return {
      ok: true,
      config,
      entry: target.entry,
      sourcePath: target.path,
      declarations,
      unit: prepared.unit,
      world,
    };
  } catch (error) {
    return compileFailure(error);
  }
};

export const compileDirectoryWorkspace = (
  configuration: string,
  files: readonly DirectoryFile[],
  evaluateStructureAudit: StructureAuditEvaluator,
  useCache = true,
  virtualLibraries?: ReadonlyMap<string, string>,
  settings?: AshfoxSettingsOverride,
): DirectoryCompilation => {
  try {
    return compileDirectoryCore(
      configuration,
      files,
      evaluateStructureAudit,
      useCache,
      virtualLibraries,
      settings,
      WORLD_EXTENSION,
    );
  } catch (error) {
    return compileFailure(error);
  }
};
