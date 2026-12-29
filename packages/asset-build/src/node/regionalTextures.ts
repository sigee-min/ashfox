/**
 * The KTX2 files of a regional world: each layer of an image, or each map, is encoded level by
 * level on the encoder workers and kept by content, so that only a layer that changed is encoded.
 *
 * Owner: asset-build/node.
 */
import { type RegionalEncoder, type RegionalImage } from '@ashfox/engine-core/exports/regional';
import {
  WORLD_TERRAIN_ARRAYS_ENCODER_ID,
  WORLD_TERRAIN_ARRAY_PROFILE,
} from '../../../library/sdk/spec/worldDelivery';
import { digest } from '../shared/digest';
import type { RegionalCache } from './regionalCache';
import type { TerrainEncodeRequest, TerrainEncodeResponse } from './terrainEncodeWorker';

export const createRegionalEncoder = (
  cache: RegionalCache,
  size: number,
  run: (task: TerrainEncodeRequest) => Promise<TerrainEncodeResponse>,
): RegionalEncoder => {
  let next = 0;
  const lanes = Array.from({ length: size }, () => Promise.resolve());
  // Keep at most one outstanding layer per available job. An unbounded
  // burst would send every layer after the first wave back to the caller.
  const encodeLayer = (image: RegionalImage) => {
    const i = next++ % size;
    const done = lanes[i]!.then(async () => (await run({ kind: 'encode-layer', image })).bytes);
    lanes[i] = done.then(
      () => {},
      () => {},
    );
    return done;
  };
  const pending = new Map<string, Promise<Uint8Array>>();
  return async (image: RegionalImage) => {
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
};
