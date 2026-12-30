import { compileDirectoryPipeline, validateEntryDeclarations } from '../compiler/directory/compile';
import { compileModels } from '../compiler/directory/models';
import { readRegionalWorld } from '../compiler/directory/regionalWorld';
import {
  compileFailure,
  type DirectoryCompilationOf,
  type EntryProductBase,
} from '../compiler/directory/workspace';
import type { StructureAuditEvaluator } from '../compiler/structure/contract';
import type { RegionalPlan } from '../compiler/world/regional';
import type { DirectoryFile } from '../project/directory/contract';
import type { AshfoxSettingsOverride } from '../settings';
import { exportProducts, type NonWorldExportProduct } from './directoryCore';

/** A world entry as read and laid out; its files are published separately, tile by tile. */
type PlannedWorld = EntryProductBase & { readonly kind: 'world'; readonly plan: RegionalPlan };
export type DirectoryProduct = NonWorldExportProduct | PlannedWorld;
export type DirectoryCompilation = DirectoryCompilationOf<DirectoryProduct>;

export const exportDirectoryWorkspace = (
  configuration: string,
  files: readonly DirectoryFile[],
  evaluateStructureAudit: StructureAuditEvaluator,
  useCache = true,
  virtualLibraries?: ReadonlyMap<string, string>,
  settings?: AshfoxSettingsOverride,
): DirectoryCompilation => {
  try {
    const compiled = compileDirectoryPipeline<PlannedWorld>(
      configuration,
      files,
      evaluateStructureAudit,
      useCache,
      {
        planEntry: ({ entry, path }, prep) => {
          const world = readRegionalWorld({
            configuration,
            files,
            virtualLibraries: virtualLibraries ?? new Map(),
            entryPath: path,
            packModules: prep.packModules,
            evaluateStructureAudit,
            settings,
          });
          const { name, previews } = world.intent;
          const declarations = validateEntryDeclarations(
            'world',
            name,
            [],
            previews,
            { entry, path },
            prep.filesByPath,
          );
          const plan = world.layOut();
          return {
            product: { kind: 'world', entry, sourcePath: path, declarations, plan },
            paths: new Set(world.dependencies.sources),
          };
        },
        compileModelsWithWorlds: compileModels,
      },
      virtualLibraries,
      settings,
    );
    const exported = exportProducts(compiled, (world: PlannedWorld) => world);
    if (!exported.ok) return exported;
    const unmatched = exported.products.flatMap((p) => (p.kind === 'world' ? p.plan.warnings : []));
    if (unmatched.length === 0) return exported;
    return { ...exported, warnings: [...(exported.warnings ?? []), ...unmatched] };
  } catch (error) {
    return compileFailure(error);
  }
};
