import {
  evaluateWorldAudit,
  prepareWorldWorkspaceEntry,
  type DirectoryFile,
} from '@ashfox/engine-core';
import { BuildFailure, type Artifact, type AssetMetadata } from '../bundle/contract';
import type { ProductByKind } from '../bundle/delivery/contract';
import { PRODUCT_DELIVERY_REGISTRY, deliverProductTarget } from '../bundle/delivery/registry';
import { compileWorldBundleParallel } from './worldChunkPool';

const buildWorldEntryProduct = async (
  configuration: string,
  files: readonly DirectoryFile[],
): Promise<ProductByKind['world']> => {
  const prepared = prepareWorldWorkspaceEntry(configuration, files);
  if (!prepared.ok) {
    const first = prepared.diagnostics[0];
    throw new BuildFailure(
      first?.code ?? 'workspace.compile',
      first?.message ?? JSON.stringify(prepared.diagnostics),
      1,
      prepared.diagnostics.map((d) => ({ severity: 'error' as const, ...d })),
      first?.hint,
    );
  }
  const bundle = await compileWorldBundleParallel(prepared.world);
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
}): Promise<{
  readonly kind: 'build-entry';
  readonly productKind: 'world';
  readonly metadata: AssetMetadata;
  readonly targets: readonly { readonly targetName: string; readonly files: readonly Artifact[] }[];
}> => {
  const product = await buildWorldEntryProduct(task.configuration, task.files);
  const targets = await Promise.all(
    task.targets.map(async (target) => ({
      targetName: target.name,
      files: (
        await deliverProductTarget({ name: target.name, format: 'glb' }, product, { buildKey: '' })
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
