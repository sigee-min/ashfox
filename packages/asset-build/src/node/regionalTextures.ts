/**
 * The KTX2 files of a regional world: each layer of an image, or each map, is encoded level by
 * level on the encoder workers and kept by content, so that only a layer that changed is encoded.
 *
 * Owner: asset-build/node.
 */
import {
  layerMips,
  type RegionalEncoder,
  type RegionalImage,
} from '@ashfox/engine-core/exports/regional';
import {
  WORLD_TERRAIN_ARRAYS_ENCODER_ID,
  WORLD_TERRAIN_ARRAY_PROFILE,
} from '../../../library/sdk/spec/worldDelivery';
import { digest } from '../shared/digest';
import type { RegionalCache } from './regionalCache';
import {
  createTerrainPoolWorker,
  resolveKtx2EncoderAssets,
  withKtx2WorkerSlot,
  type TerrainPoolWorker,
} from './terrainEncodeWorker';
import { resolveWorkerCount } from './workerPool';

export const createRegionalEncoder = (
  cache: RegionalCache,
  signal?: AbortSignal,
): {
  readonly encode: RegionalEncoder;
  readonly close: () => Promise<void>;
} => {
  const limit = resolveWorkerCount(Number.MAX_SAFE_INTEGER);
  const workers: TerrainPoolWorker[] = [];
  const idle: TerrainPoolWorker[] = [];

  let assets: ReturnType<typeof resolveKtx2EncoderAssets> | undefined;
  let closed = false;

  const encodeLayer = (image: RegionalImage) =>
    withKtx2WorkerSlot(limit, async () => {
      if (closed) throw new Error('The texture encoder is closed');
      let worker = idle.pop();
      if (!worker) {
        assets ??= resolveKtx2EncoderAssets();
        worker = createTerrainPoolWorker(assets, signal);
        workers.push(worker);
      }
      try {
        return await worker.send({ srgb: image.slot === 'base', levels: layerMips(image, 0) });
      } finally {
        idle.push(worker);
      }
    });

  const pending = new Map<string, Promise<Uint8Array>>();
  const encode = async (image: RegionalImage) => {
    const { slot, width, height, cutoffs, layers } = image;
    const inputs = [
      WORLD_TERRAIN_ARRAYS_ENCODER_ID,
      WORLD_TERRAIN_ARRAY_PROFILE,
      slot,
      width,
      height,
      cutoffs?.[0],
      digest(layers[0]!),
      ...(image.normals ? [digest(image.normals[0]!)] : []),
    ];
    const key = JSON.stringify(inputs);
    const hit = pending.get(key);
    if (hit) return hit;
    const built = cache.reuse(
      'layer',
      inputs,
      () => encodeLayer(image),
      (bytes) => bytes.length,
    );
    pending.set(key, built);
    return built;
  };
  return {
    encode,
    close: async () => {
      closed = true;
      await Promise.all(workers.map((worker) => worker.close()));
    },
  };
};
