import {
  evaluateWorldAudit,
  prepareWorldWorkspaceEntry,
  readDirectoryWorkspace,
  type AshfoxSettingsOverride,
  type DirectoryFile,
} from '@ashfox/engine-core';
import { failureFromDiagnostics } from '../bundle/failure';
import type { Artifact, AssetMetadata } from '../bundle/contract';
import type { ProductByKind } from '../bundle/delivery/contract';
import { PRODUCT_DELIVERY_REGISTRY, deliverProductTarget } from '../bundle/delivery/registry';
import { compileWorldBundleParallel } from './worldChunkPool';
import { compileWorldLifeModels } from './worldImports';

const buildWorldEntryProduct = async (
  configuration: string,
  files: readonly DirectoryFile[],
  settings?: AshfoxSettingsOverride,
  maxWorkers?: number,
): Promise<ProductByKind['world']> => {
  const prepared = prepareWorldWorkspaceEntry(configuration, files, undefined, settings);
  if (!prepared.ok) throw failureFromDiagnostics(prepared.diagnostics);
  const parallelOptions = {
    ...(settings ? { settings } : {}),
    ...(maxWorkers !== undefined ? { maxWorkers } : {}),
  };
  const bundle = await compileWorldBundleParallel(
    prepared.world,
    Object.keys(parallelOptions).length > 0 ? parallelOptions : undefined,
  );
  const audit = evaluateWorldAudit(prepared.world, bundle);
  return {
    kind: 'world',
    entry: prepared.entry,
    sourcePath: prepared.sourcePath,
    declarations: prepared.declarations,
    world: prepared.world,
    bundle,
    audit,
  };
};

export const runBuildWorldTask = async (task: {
  readonly configuration: string;
  readonly files: readonly DirectoryFile[];
  readonly targets: readonly { readonly name: string }[];
  readonly settings?: AshfoxSettingsOverride;
  readonly chunkWorkers?: number;
}): Promise<{
  readonly kind: 'build-entry';
  readonly productKind: 'world';
  readonly metadata: AssetMetadata;
  readonly targets: readonly { readonly targetName: string; readonly files: readonly Artifact[] }[];
}> => {
  const product = await buildWorldEntryProduct(
    task.configuration,
    task.files,
    task.settings,
    task.chunkWorkers,
  );
  const worldNpcs = await compileWorldLifeModels(product.world, {
    sourcePath: product.sourcePath,
    files: task.files,
    workspace: readDirectoryWorkspace(task.configuration),
  });
  const targets = await Promise.all(
    task.targets.map(async (target) => ({
      targetName: target.name,
      files: (
        await deliverProductTarget({ name: target.name, format: 'glb' }, product, {
          buildKey: '',
          worldNpcs,
        })
      ).files,
    })),
  );
  return {
    kind: 'build-entry',
    productKind: 'world',
    metadata: PRODUCT_DELIVERY_REGISTRY.world.buildMetadata(product),
    targets,
  };
};
