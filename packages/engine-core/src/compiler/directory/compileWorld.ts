import type { DirectoryFile, DirectoryWorkspace } from '../../project/directory/contract';
import { validateAssetDeclarations } from '../../project/directory/declarations';
import type { WorldSourceUnit } from '../../project/world';
import type { AshfoxSettingsOverride } from '../../settings';
import { attachPreviewCameras, type WorldPreviewRequest } from '../camera/views';
import type { StructureAuditEvaluator } from '../structure/contract';
import { unmatchedAmbienceRules } from '../world/ambienceRules';
import {
  compileDirectoryPipeline,
  type NonWorldDirectoryProduct,
  type WorldPipelineHooks,
} from './compile';
import {
  compileFailure,
  createCameraLookup,
  createDirectoryWorkspaceCache,
  entryTopKind,
  prepareWorkspaceInputs,
  type DirectoryCompilationOf,
  type DirectoryEntry,
  type DirectoryFailure,
} from './workspace';
import { planDirectoryWorld, type WorldDirectoryProduct } from './world';
import {
  attachSingleWorldPropModels,
  collectPlanFixtureFiles,
  compileDirectoryModelsWithWorlds,
  type PendingWorld,
} from './worldModels';

export type { WorldDirectoryProduct };

type DirectoryProduct = NonWorldDirectoryProduct | WorldDirectoryProduct;

const planValidatedWorldEntry = (
  entry: DirectoryEntry,
  prep: ReturnType<typeof prepareWorkspaceInputs>,
  request?: WorldPreviewRequest,
) => {
  const plan = planDirectoryWorld(
    prep.filesByPath,
    entry.path,
    prep.config.packages,
    prep.effectiveSettings,
    prep.cache,
    prep.cameraFor,
    request,
  );
  if (plan.unit.id !== entry.entry.entryName) {
    throw new Error(`Entry name must match world id: ${entry.path}`);
  }
  const declarations = (cameraViews = plan.cameraViews) =>
    attachPreviewCameras(
      plan.previews ??
        validateAssetDeclarations('world', plan.unit.outputs, plan.unit.previews, entry.path),
      cameraViews,
    );
  return { plan, declarations };
};

const worldPipelineHooks: WorldPipelineHooks<PendingWorld> = {
  planEntry: (entry, prep) => {
    const { plan, declarations } = planValidatedWorldEntry(entry, prep);
    return {
      product: {
        kind: 'world',
        entry: entry.entry,
        sourcePath: entry.path,
        plan,
        declarations: declarations(),
      },
      paths: plan.paths,
    };
  },
  compileModelsWithWorlds: compileDirectoryModelsWithWorlds,
};

export const compileDirectoryWorkspace = (
  configuration: string,
  files: readonly DirectoryFile[],
  evaluateStructureAudit: StructureAuditEvaluator,
  useCache = true,
  virtualLibraries?: ReadonlyMap<string, string>,
  settings?: AshfoxSettingsOverride,
): DirectoryCompilationOf<DirectoryProduct> => {
  try {
    const result = compileDirectoryPipeline(
      configuration,
      files,
      evaluateStructureAudit,
      useCache,
      worldPipelineHooks,
      virtualLibraries,
      settings,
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

export const prepareWorldWorkspaceEntry = (
  configuration: string,
  files: readonly DirectoryFile[],
  virtualLibraries?: ReadonlyMap<string, string>,
  settings?: AshfoxSettingsOverride,
  request?: WorldPreviewRequest,
):
  | (WorldDirectoryProduct & {
      readonly ok: true;
      readonly config: DirectoryWorkspace;
      readonly unit: WorldSourceUnit;
    })
  | DirectoryFailure => {
  try {
    const prep = prepareWorkspaceInputs(
      configuration,
      files,
      createDirectoryWorkspaceCache(),
      virtualLibraries,
      settings,
    );
    if (prep.failure) return prep.failure;
    const target = prep.entries[0]!;
    if (prep.entries.length !== 1 || entryTopKind(target.path, prep.filesByPath) !== 'world') {
      throw new Error('Expected single world workspace entry');
    }
    const { plan, declarations } = planValidatedWorldEntry(target, prep, request);
    const world = attachSingleWorldPropModels(
      prep.config,
      prep.filesByPath,
      target.path,
      plan,
      prep,
    );
    return {
      ok: true,
      kind: 'world',
      config: prep.config,
      entry: target.entry,
      sourcePath: target.path,
      declarations: declarations(world.cameraViews),
      unit: plan.unit,
      world,
      propModelSources: plan.propModelSources,
    };
  } catch (error) {
    return compileFailure(error);
  }
};

export const collectWorldFixtureFiles = (
  config: DirectoryWorkspace,
  files: readonly DirectoryFile[],
  entryPath: string,
  virtualLibraries?: ReadonlyMap<string, string>,
): readonly DirectoryFile[] => {
  const filesByPath = new Map(files.map((f) => [f.path, f]));
  if (!filesByPath.has(entryPath) || entryTopKind(entryPath, filesByPath) !== 'world') return [];
  const cache = createDirectoryWorkspaceCache();
  const plan = planDirectoryWorld(filesByPath, entryPath, config.packages, undefined, cache);
  const res = { cameraFor: createCameraLookup(), cache, virtualLibraries };
  return collectPlanFixtureFiles(config, filesByPath, plan, entryPath, res);
};
