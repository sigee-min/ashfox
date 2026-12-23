import { markAsUntransferable } from 'node:worker_threads';
import './nodeHash';
import {
  decodeMeshoptGltfView,
  waitForMeshoptEncoder,
  worldModelBindings,
  type AshfoxSettingsOverride,
  type DirectoryFile,
} from '@ashfox/engine-core/exports/nonWorld';
import { evaluateWorldAudit, prepareWorldWorkspaceEntry } from '@ashfox/engine-core/exports/world';
import { compareText } from '@ashfox/internal-contracts';
import { BuildFailure, type Artifact } from '../bundle/contract';
import { planWorldTerrainArrayEncoding } from '../bundle/delivery/terrainArrays';
import { failureFromDiagnostics } from '../bundle/failure';
import {
  PRODUCT_DELIVERY_REGISTRY,
  deliverAuditedTarget,
  prepareProductDelivery,
  type ProductByKind,
} from '../bundle/delivery/registry';
import type { DiskCacheContext } from './diskCache';
import { encodeTerrainSlots } from './terrainSlots';
import type { BuildWorldReply, BuildWorldTaskInput, WorldImportsEvent } from './workerCore';
import type { WorkerEventEmitter } from './workerPool';
import { compileWorldBundleParallel } from './worldChunkPool';

const buildWorldImportsEvent = (world: ProductByKind['world']['world']): WorldImportsEvent => ({
  models: worldModelBindings(world.worldState.life),
  structures: [
    ...new Set(world.settlements.flatMap((s) => s.placements.map((p) => p.structure))),
  ].sort(compareText),
  entryImports: world.source.entryImports.map(({ kind, path }) => ({ kind, path })),
});

const buildWorldEntryProduct = async (
  configuration: string,
  files: readonly DirectoryFile[],
  settings?: AshfoxSettingsOverride,
  maxWorkers?: number,
  onWorldImports?: (imports: WorldImportsEvent) => void,
): Promise<{ readonly product: ProductByKind['world']; readonly imports: WorldImportsEvent }> => {
  const prepared = prepareWorldWorkspaceEntry(configuration, files, undefined, settings);
  if (!prepared.ok) throw failureFromDiagnostics(prepared.diagnostics);
  const imports = buildWorldImportsEvent(prepared.world);
  onWorldImports?.(imports);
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
    product: {
      kind: prepared.kind,
      entry: prepared.entry,
      sourcePath: prepared.sourcePath,
      declarations: prepared.declarations,
      world: prepared.world,
      propModelSources: prepared.propModelSources,
      bundle,
      audit,
    },
    imports,
  };
};

export const runBuildWorldTask = async (
  task: BuildWorldTaskInput,
  emitEvent?: WorkerEventEmitter,
): Promise<BuildWorldReply> => {
  const { product, imports } = await buildWorldEntryProduct(
    task.configuration,
    task.files,
    task.settings,
    task.chunkWorkers,
    emitEvent ? (value) => emitEvent('world-imports', value) : undefined,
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
    ...imports,
    productKind: 'world',
    metadata: PRODUCT_DELIVERY_REGISTRY.world.buildMetadata(product),
    targets,
  };
};

/** Encodes a world's reachable terrain layers into KTX2 2D-array artifacts with per-layer and per-slot caching. */
export const encodeWorldTerrainArrays = async (
  files: readonly Artifact[],
  cache: DiskCacheContext,
  signal?: AbortSignal,
): Promise<readonly Artifact[]> => {
  await waitForMeshoptEncoder();
  const plan = planWorldTerrainArrayEncoding(
    files,
    (target, count, stride, source, mode, filter) => {
      const decoded = decodeMeshoptGltfView(source, {
        count,
        byteStride: stride,
        mode,
        ...(filter === 'OCTAHEDRAL' ||
        filter === 'QUATERNION' ||
        filter === 'EXPONENTIAL' ||
        filter === 'NONE'
          ? { filter }
          : {}),
      });
      if (!decoded) throw new BuildFailure('export.terrain-arrays', 'Meshopt decode failed', 3);
      target.set(decoded);
    },
  );
  return plan ? encodeTerrainSlots(plan, cache, signal) : [];
};
