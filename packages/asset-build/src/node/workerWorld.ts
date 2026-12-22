import { markAsUntransferable } from 'node:worker_threads';
import {
  worldModelBindings,
  type AshfoxSettingsOverride,
  type DirectoryFile,
} from '@ashfox/engine-core/exports/nonWorld';
import { evaluateWorldAudit, prepareWorldWorkspaceEntry } from '@ashfox/engine-core/exports/world';
import { compareText } from '@ashfox/internal-contracts';
import { failureFromDiagnostics } from '../bundle/failure';
import {
  PRODUCT_DELIVERY_REGISTRY,
  deliverAuditedTarget,
  prepareProductDelivery,
  type ProductByKind,
} from '../bundle/delivery/registry';
import type { BuildWorldReply, BuildWorldTaskInput } from './workerCore';
import { compileWorldBundleParallel } from './worldChunkPool';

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
  // Protect only process-wide atlas buffers retained for subsequent builds.
  for (const texture of bundle.textures) {
    if (texture.ownership === 'retained') markAsUntransferable(texture.bytes.buffer);
  }
  const audit = evaluateWorldAudit(prepared.world, bundle);
  return {
    kind: prepared.kind,
    entry: prepared.entry,
    sourcePath: prepared.sourcePath,
    declarations: prepared.declarations,
    world: prepared.world,
    propModelSources: prepared.propModelSources,
    bundle,
    audit,
  };
};

export const runBuildWorldTask = async (task: BuildWorldTaskInput): Promise<BuildWorldReply> => {
  const product = await buildWorldEntryProduct(
    task.configuration,
    task.files,
    task.settings,
    task.chunkWorkers,
  );
  const firstTargetName = task.targets[0]?.name ?? product.entry.entryName;
  const audited = prepareProductDelivery(product, firstTargetName);
  const targets = await Promise.all(
    task.targets.map(async (target) => ({
      targetName: target.name,
      files: (
        await deliverAuditedTarget(audited, target, {
          buildKey: '',
        })
      ).files,
    })),
  );
  return {
    kind: 'build-world',
    models: worldModelBindings(product.world.worldState.life),
    structures: [
      ...new Set(product.world.settlements.flatMap((s) => s.placements.map((p) => p.structure))),
    ].sort(compareText),
    entryImports: product.world.source.entryImports.map(({ kind, path }) => ({ kind, path })),
    productKind: 'world',
    metadata: PRODUCT_DELIVERY_REGISTRY.world.buildMetadata(product),
    targets,
  };
};
