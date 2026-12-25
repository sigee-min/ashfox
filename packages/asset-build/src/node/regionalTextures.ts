/**
 * The KTX2 files of a regional world: each layer of an image, or each map, is encoded level by
 * level on the encoder workers and kept by content, so that only a layer that changed is encoded.
 *
 * Owner: asset-build/node.
 */
import { promisify } from 'node:util';
import * as zlib from 'node:zlib';
import {
  layerMips,
  type RegionalEncoder,
  type RegionalImage,
} from '@ashfox/engine-core/exports/regional';
import {
  WORLD_TERRAIN_ARRAYS_ENCODER_ID,
  WORLD_TERRAIN_ARRAY_PROFILE,
} from '../../../library/sdk/spec/worldDelivery';
import { ktx2LayerLevels, writeKtx2Array } from '../bundle/delivery/terrainArrays';
import { digest, json } from '../shared/digest';
import type { DiskCacheContext } from '../bundle/contract';
import { readCacheBinary, writeCacheBinary } from './diskCache';
import {
  createTerrainPoolWorker,
  resolveKtx2EncoderAssets,
  withKtx2WorkerSlot,
  type TerrainPoolWorker,
} from './terrainEncodeWorker';
import { resolveWorkerCount } from './workerPool';

const zstd = promisify(zlib.zstdCompress);

type Levels = readonly Uint8Array[];

const isKept = (value: unknown): value is { readonly levels: number } =>
  typeof (value as { levels?: unknown } | null)?.levels === 'number';

export const createRegionalEncoder = (
  cache: DiskCacheContext,
  signal?: AbortSignal,
): { readonly encode: RegionalEncoder; readonly close: () => Promise<void> } => {
  const limit = resolveWorkerCount(Number.MAX_SAFE_INTEGER);
  const workers: TerrainPoolWorker[] = [];
  const idle: TerrainPoolWorker[] = [];
  const layers = new Map<string, Promise<Levels>>();
  let assets: ReturnType<typeof resolveKtx2EncoderAssets> | undefined;
  let closed = false;

  const encodeLevels = async (image: RegionalImage, layer: number): Promise<Levels> =>
    Promise.all(
      layerMips(image, layer).map(({ width, height, data }) =>
        withKtx2WorkerSlot(limit, async () => {
          if (closed) throw new Error('The texture encoder is closed');
          let worker = idle.pop();
          if (!worker) {
            assets ??= resolveKtx2EncoderAssets();
            workers.push((worker = createTerrainPoolWorker(assets, signal)));
          }
          try {
            return await worker.send({
              kind: 'encode',
              width,
              height,
              mipGen: false,
              srgb: image.slot === 'base',
              normalRenorm: false,
              uastcLevel: WORLD_TERRAIN_ARRAY_PROFILE.uastcLevel,
              rdoScalar: WORLD_TERRAIN_ARRAY_PROFILE.rdoScalar,
              layers: [data],
            });
          } finally {
            idle.push(worker);
          }
        }),
      ),
    );

  const layerOf = (image: RegionalImage, layer: number): Promise<Levels> => {
    const { slot, width, height, cutoffs } = image;
    const { codec, uastcLevel, rdoScalar } = WORLD_TERRAIN_ARRAY_PROFILE;
    const key = `regional-layer-${digest(
      json({
        encoder: WORLD_TERRAIN_ARRAYS_ENCODER_ID,
        codec,
        uastcLevel,
        rdoScalar,
        slot,
        width,
        height,
        cutoff: cutoffs?.[layer] ?? null,
        rgba: digest(image.layers[layer]!),
      }),
    )}`;
    let levels = layers.get(key);
    if (!levels) {
      const kept = readCacheBinary(cache, key, isKept);
      levels = kept
        ? Promise.resolve(kept.blobs)
        : encodeLevels(image, layer).then((made) => {
            writeCacheBinary(cache, key, { levels: made.length }, made);
            return made;
          });
      layers.set(key, levels);
    }
    return levels;
  };

  return {
    encode: async (image) => {
      const encoded = await Promise.all(image.layers.map((_, layer) => layerOf(image, layer)));
      const levels = await Promise.all(
        ktx2LayerLevels(encoded).map(async (raw) => ({
          data: new Uint8Array(
            await zstd(raw, {
              params: {
                [zlib.constants.ZSTD_c_compressionLevel]: WORLD_TERRAIN_ARRAY_PROFILE.zstdLevel,
              },
            }),
          ),
          uncompressedLen: raw.length,
        })),
      );
      signal?.throwIfAborted();
      return writeKtx2Array(encoded[0]![0]!, encoded.length, levels);
    },
    close: async () => {
      closed = true;
      await Promise.all(workers.map((worker) => worker.close()));
    },
  };
};
