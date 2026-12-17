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
  entryTopKind,
  prepareWorkspaceInputs,
  type DirectoryCompilationOf,
  type DirectoryFailure,
} from './workspace';
import { planDirectoryWorld, type PendingWorld, type WorldDirectoryProduct } from './world';
import { attachSingleWorldPropModels, compileDirectoryModelsWithWorlds } from './worldProps';

export type { WorldDirectoryProduct };

type DirectoryProduct = NonWorldDirectoryProduct | WorldDirectoryProduct;

const worldPipelineHooks: WorldPipelineHooks<PendingWorld> = {
  planEntry: (entry, prep) => {
    const compiled = planDirectoryWorld(
      prep.filesByPath,
      entry.path,
      prep.config.packages,
      prep.effectiveSettings,
      prep.cache,
      prep.cameraFor,
    );
    const declarations = attachPreviewCameras(
      validateAssetDeclarations('world', compiled.unit.outputs, compiled.unit.previews, entry.path),
      compiled.cameraViews,
    );
    if (compiled.unit.id !== entry.entry.entryName) {
      throw new Error(`Entry name must match world id: ${entry.path}`);
    }
    return {
      product: {
        kind: 'world',
        entry: entry.entry,
        sourcePath: entry.path,
        plan: compiled,
        declarations,
      },
      paths: compiled.paths,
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
      undefined,
      virtualLibraries,
      settings,
    );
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
