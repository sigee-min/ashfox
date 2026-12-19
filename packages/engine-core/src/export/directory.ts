import type { StructureAuditEvaluator } from '../compiler/structure/contract';
import type { DirectoryFile } from '../project/directory/contract';
import { evaluateWorldAudit, type WorldAuditReport } from '../audit/world/evaluate';
import { compileDirectoryWorkspace } from '../compiler/directory/compileWorld';
import type { DirectoryCompilationOf } from '../compiler/directory/workspace';
import type { WorldDirectoryProduct } from '../compiler/directory/compileWorld';
import {
  hasSettingsOverride,
  mergeSettingsOverrides,
  validateSettingsLayer,
  type AshfoxSettingsOverride,
} from '../settings';
import { exportProducts, type NonWorldExportProduct } from './directoryCore';
import { buildWorldGltfBundle, type WorldGltfBundle } from './targets/gltf/world/worldGltf';

type ExportedWorld = WorldDirectoryProduct & {
  readonly bundle: WorldGltfBundle;
  readonly audit: WorldAuditReport;
};
export type DirectoryProduct = NonWorldExportProduct | ExportedWorld;
export type DirectoryCompilation = DirectoryCompilationOf<DirectoryProduct>;

export const exportDirectoryWorkspace = (
  configuration: string,
  files: readonly DirectoryFile[],
  evaluateStructureAudit: StructureAuditEvaluator,
  useCache = true,
  virtualLibraries?: ReadonlyMap<string, string>,
  override?: AshfoxSettingsOverride,
): DirectoryCompilation => {
  const compiled = compileDirectoryWorkspace(
    configuration,
    files,
    evaluateStructureAudit,
    useCache,
    virtualLibraries,
    override,
  );
  const merged =
    compiled.ok && (compiled.config.settings || override)
      ? mergeSettingsOverrides(
          validateSettingsLayer(compiled.config.settings, 'workspace.settings'),
          validateSettingsLayer(override, 'settings'),
        )
      : undefined;
  const settings = hasSettingsOverride(merged) ? merged : undefined;
  return exportProducts(compiled, (product: WorldDirectoryProduct) => {
    const bundle = buildWorldGltfBundle(product.world, settings);
    return { ...product, bundle, audit: evaluateWorldAudit(product.world, bundle) };
  });
};
