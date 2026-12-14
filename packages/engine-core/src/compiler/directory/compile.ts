import { unmatchedAmbienceRules } from '../world/ambienceRules';
import type { WorldPreviewRequest } from '../camera/observation';
import { attachPreviewCameras } from '../camera/views';
import { validateAssetDeclarations } from '../../project/directory/declarations';
import type { DirectoryFile, DirectoryWorkspace } from '../../project/directory/contract';
import type { WorldSourceUnit } from '../../project/world';
import type { AshfoxSettingsOverride } from '../../settings';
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
  type NonWorldDirectoryProduct,
} from './registry';
import { planDirectoryWorld, type PendingWorld, type WorldDirectoryProduct } from './world';
import { attachSingleWorldPropModels, compileDirectoryModels } from './worldProps';

export { computeDirectoryBuildIdentity };

export type DirectoryProduct = NonWorldDirectoryProduct | WorldDirectoryProduct;

type DirectoryCompilation = DirectoryCompilationOf<DirectoryProduct>;
type DirectoryFailure = {
  readonly ok: false;
  readonly diagnostics: readonly DirectoryDiagnostic[];
};

const compileWorldDomain = (
  entry: DirectoryEntry,
  ctx: DomainCompileContext,
): DomainCompiledOutcome<NonWorldDirectoryProduct | PendingWorld> => {
  const compiled = planDirectoryWorld(
    ctx.filesByPath,
    entry.path,
    ctx.packages,
    ctx.settings,
    ctx.cache,
    ctx.cameraFor,
  );
  return {
    ok: true,
    id: compiled.unit.id,
    outputs: compiled.unit.outputs,
    previews: compiled.unit.previews,
    cameraViews: compiled.cameraViews,
    nonModelPaths: compiled.paths,
    toProduct: (selector, sourcePath, declarations) => ({
      kind: 'world',
      entry: selector,
      sourcePath,
      plan: compiled,
      declarations,
    }),
  };
};

const WORLD_EXTENSION: DirectoryWorldExtension<PendingWorld> = {
  compiler: { kind: 'world', compile: compileWorldDomain },
  compileModels: compileDirectoryModels,
};

type PreparedWorldWorkspace =
  | (WorldDirectoryProduct & {
      readonly ok: true;
      readonly config: DirectoryWorkspace;
      readonly unit: WorldSourceUnit;
    })
  | DirectoryFailure;

export const prepareWorldWorkspaceEntry = (
  configuration: string,
  files: readonly DirectoryFile[],
  virtualLibraries?: ReadonlyMap<string, string>,
  settings?: AshfoxSettingsOverride,
  request?: WorldPreviewRequest,
): PreparedWorldWorkspace => {
  try {
    const prep = prepareWorkspaceInputs(configuration, files, false, virtualLibraries, settings);
    if (prep.failure) return prep.failure;
    const { config, effectiveSettings, filesByPath, entries } = prep;
    const target = entries[0]!;
    if (entries.length !== 1 || entryTopKind(target.path, filesByPath) !== 'world') {
      throw new Error('Expected single world workspace entry');
    }
    const prepared = planDirectoryWorld(
      filesByPath,
      target.path,
      config.packages,
      effectiveSettings,
      prep.cache,
      prep.cameraFor,
      request,
    );
    if (prepared.unit.id !== target.entry.entryName) {
      throw new Error(`Entry name must match world id: ${target.path}`);
    }
    const world = attachSingleWorldPropModels(config, filesByPath, target.path, prepared, prep);
    const declarations = attachPreviewCameras(
      prepared.previews ??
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
      kind: 'world',
      config,
      entry: target.entry,
      sourcePath: target.path,
      declarations,
      unit: prepared.unit,
      world,
      propModelSources: prepared.propModelSources,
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
    const result = compileDirectoryCore(
      configuration,
      files,
      evaluateStructureAudit,
      useCache,
      virtualLibraries,
      settings,
      WORLD_EXTENSION,
    );
    if (!result.ok) return result;
    const warnings = [...(result.warnings ?? [])];
    const products = result.products.map((p): DirectoryProduct => {
      if (p.kind !== 'world') return p;
      const { plan, bindings, ...entry } = p;
      const world = plan.build(bindings);
      warnings.push(...unmatchedAmbienceRules(plan.ambience, world));
      return { ...entry, world, propModelSources: plan.propModelSources };
    });
    return {
      ...result,
      products: Object.freeze(products),
      ...(warnings.length ? { warnings: Object.freeze(warnings) } : {}),
    };
  } catch (error) {
    return compileFailure(error);
  }
};
