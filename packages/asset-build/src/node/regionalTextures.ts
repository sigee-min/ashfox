/**
 * The KTX2 files of a regional world: each layer of an image, or each map, is encoded level by
 * level on the encoder workers and kept by content, so that only a layer that changed is encoded.
 *
 * Owner: asset-build/node.
 */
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
import { ktx2Blocks, writeKtx2Layer } from '../bundle/delivery/terrainArrays';
import { digest } from '../shared/digest';
import type { RegionalCache } from './regionalCache';
import {
  createTerrainPoolWorker,
  resolveKtx2EncoderAssets,
  withKtx2WorkerSlot,
  type TerrainPoolWorker,
} from './terrainEncodeWorker';
import { resolveWorkerCount } from './workerPool';

interface Slot {
  readonly worker: TerrainPoolWorker;
  readonly compressor: zlib.ZstdCompress;
}

// A slot processes one mip at a time. Finish its independent frame, keeping only the
// compressor workspace for the next mip. A one-shot sync encode changes the frame header.
const compress = (stream: zlib.ZstdCompress, raw: Uint8Array) =>
  new Promise<Uint8Array>((resolve, reject) => {
    const chunks: Buffer[] = [];
    const collect = (chunk: Buffer) => chunks.push(chunk);
    stream.on('data', collect);
    stream.once('error', reject);
    stream.write(raw);
    stream.flush(zlib.constants.ZSTD_e_end, () => {
      stream.off('data', collect);
      if (stream.destroyed) return reject(stream.errored ?? new Error('Texture encoder closed'));
      stream.off('error', reject);
      resolve(chunks.length === 1 ? chunks[0]! : Buffer.concat(chunks));
    });
  });

export const createRegionalEncoder = (
  cache: RegionalCache,
  signal?: AbortSignal,
): {
  readonly encode: RegionalEncoder;
  readonly close: () => Promise<void>;
} => {
  const limit = resolveWorkerCount(Number.MAX_SAFE_INTEGER);
  const slots: Slot[] = [];
  const idle: Slot[] = [];

  let assets: ReturnType<typeof resolveKtx2EncoderAssets> | undefined;
  let closed = false;

  const encodeLevels = async (image: RegionalImage) =>
    Promise.all(
      layerMips(image, 0).map(({ width, height, data }) =>
        withKtx2WorkerSlot(limit, async () => {
          if (closed) throw new Error('The texture encoder is closed');
          let slot = idle.pop();
          if (!slot) {
            assets ??= resolveKtx2EncoderAssets();
            slot = {
              worker: createTerrainPoolWorker(assets, signal),
              compressor: zlib.createZstdCompress({
                params: {
                  [zlib.constants.ZSTD_c_compressionLevel]: WORLD_TERRAIN_ARRAY_PROFILE.zstdLevel,
                },
              }),
            };
            slots.push(slot);
          }
          try {
            const template = await slot.worker.send({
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
            const raw = ktx2Blocks(template);
            return {
              template,
              data: await compress(slot.compressor, raw),
              uncompressedLen: raw.length,
            };
          } finally {
            idle.push(slot);
          }
        }),
      ),
    );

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
    ];
    const key = JSON.stringify(inputs);
    const hit = pending.get(key);
    if (hit) return hit;
    const built = cache.reuse(
      'layer',
      inputs,
      async () => {
        const levels = await encodeLevels(image);
        return writeKtx2Layer(levels[0]!.template, levels);
      },
      (bytes) => bytes.length,
    );
    pending.set(key, built);
    return built;
  };
  return {
    encode,
    close: async () => {
      closed = true;
      await Promise.all(
        slots.map(({ worker, compressor }) => {
          compressor.close();
          return worker.close();
        }),
      );
    },
  };
};
