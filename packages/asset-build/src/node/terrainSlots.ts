/**
 * The KTX2 arrays of planned terrain slots, encoded on a pool of encoder workers and kept by
 * content: a slot whose sheet did not change is read, and one whose sheet did change only encodes
 * the layers that differ.
 */
import * as zlib from 'node:zlib';
import {
  WORLD_TERRAIN_ARRAYS_ENCODER_ID,
  WORLD_TERRAIN_ARRAY_PROFILE,
  validateKtx2Header,
} from '../../../library/sdk/spec/worldDelivery';
import { digest, json } from '../shared/digest';
import type { Artifact } from '../bundle/contract';
import {
  finalizeTerrainArrayArtifacts,
  mergeKtx2ArrayBatches,
  sliceSlotLayers,
  type PlannedTerrainArrays,
  type PlannedTerrainArraySlot,
} from '../bundle/delivery/terrainArrays';
import { readCacheBinary, writeCacheBinary, type DiskCacheContext } from './diskCache';
import {
  createTerrainPoolWorker,
  resolveKtx2EncoderAssets,
  withKtx2WorkerSlot,
  type TerrainBatchJob,
  type TerrainPoolWorker,
} from './terrainEncodeWorker';
import { resolveWorkerCount } from './workerPool';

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
            width: layerIndex.tilePx,
            height: layerIndex.tilePx,
            mipGen: true,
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

export const encodeTerrainSlots = async (
  plan: PlannedTerrainArrays,
  cache: DiskCacheContext,
  signal?: AbortSignal,
): Promise<readonly Artifact[]> => {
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
