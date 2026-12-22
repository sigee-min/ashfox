import { markAsUntransferable } from 'node:worker_threads';
import * as zlib from 'node:zlib';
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
import {
  WORLD_TERRAIN_ARRAYS_ENCODER_ID,
  WORLD_TERRAIN_ARRAY_PROFILE,
  validateKtx2Header,
} from '../../../library/sdk/spec/worldDelivery';
import { digest, json } from '../shared/digest';
import { BuildFailure, type Artifact } from '../bundle/contract';
import {
  finalizeTerrainArrayArtifacts,
  mergeKtx2ArrayBatches,
  planWorldTerrainArrayEncoding,
  sliceSlotLayers,
  type PlannedTerrainArraySlot,
} from '../bundle/delivery/terrainArrays';
import { failureFromDiagnostics } from '../bundle/failure';
import {
  PRODUCT_DELIVERY_REGISTRY,
  deliverAuditedTarget,
  prepareProductDelivery,
  type ProductByKind,
} from '../bundle/delivery/registry';
import { readCacheBinary, writeCacheBinary, type DiskCacheContext } from './diskCache';
import {
  createTerrainPoolWorker,
  resolveKtx2EncoderAssets,
  withKtx2WorkerSlot,
  type TerrainBatchJob,
  type TerrainPoolWorker,
} from './terrainEncodeWorker';
import type { BuildWorldReply, BuildWorldTaskInput, WorldImportsEvent } from './workerCore';
import { resolveWorkerCount, type WorkerEventEmitter } from './workerPool';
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

const mergeTerrainSlotsParallel = async (
  workers: readonly TerrainPoolWorker[],
  missingSlots: readonly PlannedTerrainArraySlot[],
  batchResults: ReadonlyMap<string, readonly Uint8Array[]>,
  layerCount: number,
  tilePx: number,
  mipLevels: number,
): Promise<Map<string, Uint8Array>> => {
  const zstdTasks: { readonly slotId: string; readonly lv: number; readonly raw: Uint8Array }[] =
    [];
  const zstdResults = new Map<string, Uint8Array[]>();
  for (const slot of missingSlots) {
    const rawList: Uint8Array[] = [];
    mergeKtx2ArrayBatches(
      batchResults.get(slot.spec.id)!,
      layerCount,
      tilePx,
      (raw) => {
        rawList.push(raw);
        return raw;
      },
      mipLevels,
    );
    zstdResults.set(slot.spec.id, new Array<Uint8Array>(rawList.length));
    rawList.forEach((raw, lv) => zstdTasks.push({ slotId: slot.spec.id, lv, raw }));
  }
  let nextZ = 0;
  const workerLimit = resolveWorkerCount(Number.MAX_SAFE_INTEGER);
  await Promise.all(
    workers.map(async (poolWorker) => {
      while (nextZ < zstdTasks.length) {
        const task = zstdTasks[nextZ++]!;
        const out = await withKtx2WorkerSlot(workerLimit, () =>
          poolWorker.send({
            kind: 'zstd',
            raw: task.raw,
            zstdLevel: WORLD_TERRAIN_ARRAY_PROFILE.zstdLevel,
          }),
        );
        zstdResults.get(task.slotId)![task.lv] = out;
      }
    }),
  );
  const mergedBySlot = new Map<string, Uint8Array>();
  for (const slot of missingSlots) {
    const compressed = zstdResults.get(slot.spec.id)!;
    let idx = 0;
    mergedBySlot.set(
      slot.spec.id,
      mergeKtx2ArrayBatches(
        batchResults.get(slot.spec.id)!,
        layerCount,
        tilePx,
        () => compressed[idx++]!,
        mipLevels,
      ),
    );
  }
  return mergedBySlot;
};

const readCachedKtx2 = (
  cache: DiskCacheContext,
  key: string,
  tilePx: number,
  layerCount: number,
  mipLevels: number,
): Uint8Array | null => {
  const hit = readCacheBinary<{ readonly version: 1; readonly size: number }>(
    cache,
    key,
    (meta, blobs): meta is { readonly version: 1; readonly size: number } =>
      typeof meta === 'object' &&
      meta !== null &&
      (meta as { version?: unknown }).version === 1 &&
      typeof (meta as { size?: unknown }).size === 'number' &&
      blobs.count === 1 &&
      blobs.byteLength(0) === (meta as { size: number }).size,
  );
  if (!hit) return null;
  try {
    validateKtx2Header(hit.blobs[0]!, { tilePx, layerCount, mipLevels });
    return new Uint8Array(hit.blobs[0]!);
  } catch {
    return null;
  }
};

const readCachedTerrainSlot = (
  slot: PlannedTerrainArraySlot,
  cache: DiskCacheContext,
  tilePx: number,
  layerCount: number,
  mipLevels: number,
): Uint8Array | null =>
  readCachedKtx2(cache, `ktx2-${slot.cacheKey}`, tilePx, layerCount, mipLevels);

const terrainLayerCacheKey = (
  slot: PlannedTerrainArraySlot,
  tilePx: number,
  rgba: Uint8Array,
): string =>
  digest(
    json({
      encoder: WORLD_TERRAIN_ARRAYS_ENCODER_ID,
      codec: WORLD_TERRAIN_ARRAY_PROFILE.codec,
      uastcLevel: WORLD_TERRAIN_ARRAY_PROFILE.uastcLevel,
      rdoScalar: WORLD_TERRAIN_ARRAY_PROFILE.rdoScalar,
      slot: slot.spec.id,
      srgb: slot.spec.srgb,
      normalRenorm: slot.spec.normalRenorm,
      tilePx,
      rgbaSha256: digest(rgba),
    }),
  );

interface MissingLayerJob {
  readonly layerKey: string;
  readonly job: TerrainBatchJob;
}

const inflatePngZlib = (data: Uint8Array): Uint8Array => new Uint8Array(zlib.inflateSync(data));

const collectSlotLayerJobs = (
  missingSlots: readonly PlannedTerrainArraySlot[],
  cache: DiskCacheContext,
  layerIndex: { readonly tilePx: number; readonly mipLevels: number },
  layersBySlot: Map<string, string[]>,
  layerBytesByKey: Map<string, Uint8Array>,
): MissingLayerJob[] => {
  const uniqueJobs: MissingLayerJob[] = [];
  const queuedKeys = new Set<string>();
  for (const slot of missingSlots) {
    const layers = sliceSlotLayers(
      slot.sourceBytes,
      layerIndex as Parameters<typeof sliceSlotLayers>[1],
      inflatePngZlib,
    );
    const keys: string[] = [];
    for (const rgba of layers) {
      const layerKey = terrainLayerCacheKey(slot, layerIndex.tilePx, rgba);
      keys.push(layerKey);
      if (layerBytesByKey.has(layerKey)) continue;
      if (cache.enabled) {
        const hit = readCachedKtx2(
          cache,
          `ktx2l-${layerKey}`,
          layerIndex.tilePx,
          1,
          layerIndex.mipLevels,
        );
        if (hit) {
          layerBytesByKey.set(layerKey, hit);
          continue;
        }
      }
      if (!queuedKeys.has(layerKey)) {
        queuedKeys.add(layerKey);
        uniqueJobs.push({
          layerKey,
          job: {
            tilePx: layerIndex.tilePx,
            srgb: slot.spec.srgb,
            normalRenorm: slot.spec.normalRenorm,
            layers: [rgba],
          },
        });
      }
    }
    layersBySlot.set(slot.spec.id, keys);
  }
  return uniqueJobs;
};

const encodeMissingTerrainSlots = async (
  missingSlots: readonly PlannedTerrainArraySlot[],
  cache: DiskCacheContext,
  layerIndex: { readonly tilePx: number; readonly layerCount: number; readonly mipLevels: number },
  signal?: AbortSignal,
): Promise<Map<string, Uint8Array>> => {
  const encoderAssets = resolveKtx2EncoderAssets();
  const layersBySlot = new Map<string, string[]>();
  const layerBytesByKey = new Map<string, Uint8Array>();
  const jobs = collectSlotLayerJobs(missingSlots, cache, layerIndex, layersBySlot, layerBytesByKey);
  const maxWorkers = Math.max(
    1,
    Math.min(
      resolveWorkerCount(Math.max(jobs.length, missingSlots.length)),
      Math.max(jobs.length, missingSlots.length),
    ),
  );
  const workers = Array.from({ length: maxWorkers }, () =>
    createTerrainPoolWorker(encoderAssets, signal),
  );
  try {
    let next = 0;
    const workerLimit = resolveWorkerCount(Number.MAX_SAFE_INTEGER);
    await Promise.all(
      workers.map(async (poolWorker) => {
        while (next < jobs.length) {
          const current = jobs[next++]!;
          const encoded = await withKtx2WorkerSlot(workerLimit, () =>
            poolWorker.send({
              kind: 'encode',
              ...current.job,
              uastcLevel: WORLD_TERRAIN_ARRAY_PROFILE.uastcLevel,
              rdoScalar: WORLD_TERRAIN_ARRAY_PROFILE.rdoScalar,
            }),
          );
          layerBytesByKey.set(current.layerKey, encoded);
          if (cache.enabled) {
            writeCacheBinary(
              cache,
              `ktx2l-${current.layerKey}`,
              { version: 1, size: encoded.byteLength },
              [encoded],
            );
          }
        }
      }),
    );
    const batchResults = new Map<string, readonly Uint8Array[]>();
    for (const slot of missingSlots) {
      batchResults.set(
        slot.spec.id,
        layersBySlot.get(slot.spec.id)!.map((key) => layerBytesByKey.get(key)!),
      );
    }
    return await mergeTerrainSlotsParallel(
      workers,
      missingSlots,
      batchResults,
      layerIndex.layerCount,
      layerIndex.tilePx,
      layerIndex.mipLevels,
    );
  } finally {
    await Promise.all(workers.map((w) => w.close()));
  }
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
  if (!plan) return [];
  const { layerIndex } = plan;
  const cachedById = new Map<string, Uint8Array>();
  const missingSlots: PlannedTerrainArraySlot[] = [];
  for (const slot of plan.slots) {
    const hit = cache.enabled
      ? readCachedTerrainSlot(
          slot,
          cache,
          layerIndex.tilePx,
          layerIndex.layerCount,
          layerIndex.mipLevels,
        )
      : null;
    if (hit) cachedById.set(slot.spec.id, hit);
    else missingSlots.push(slot);
  }
  if (missingSlots.length > 0) {
    const mergedBySlot = await encodeMissingTerrainSlots(missingSlots, cache, layerIndex, signal);
    for (const slot of missingSlots) {
      const merged = mergedBySlot.get(slot.spec.id)!;
      cachedById.set(slot.spec.id, merged);
      if (cache.enabled) {
        writeCacheBinary(cache, `ktx2-${slot.cacheKey}`, { version: 1, size: merged.byteLength }, [
          merged,
        ]);
      }
    }
  }
  const finalized = finalizeTerrainArrayArtifacts(
    layerIndex,
    plan.slots.map((slot) => ({
      spec: slot.spec,
      sourceSha256: slot.sourceSha256,
      bytes: cachedById.get(slot.spec.id)!,
    })),
  );
  return finalized.artifacts;
};
