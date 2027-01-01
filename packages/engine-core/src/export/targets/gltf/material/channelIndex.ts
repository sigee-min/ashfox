import type { GltfMaterial, GltfSampler } from '../contract';
import type { GltfBinaryWriter } from '../mesh/binary';
import { ensureGltfSampler, pushGltfImageTexture, type GltfImageTextureSink } from './atlasPack';

/** Names the index image on every material that samples this base colour image. */
export const bindChannelIndex = (
  png: Uint8Array,
  size: readonly [number, number],
  baseTexIdx: number,
  writer: GltfBinaryWriter,
  sink: GltfImageTextureSink & {
    readonly samplers: GltfSampler[];
    readonly materials: GltfMaterial[];
  },
): void => {
  const sampler = ensureGltfSampler(sink.samplers, {
    magFilter: 9728,
    minFilter: 9728,
  });
  const index = pushGltfImageTexture(png, 'ashfox_channel_index', sampler, writer, sink);
  for (const material of sink.materials)
    if (material.pbrMetallicRoughness.baseColorTexture?.index === baseTexIdx)
      material.extras = { ...material.extras, ashfoxChannels: { index, size } };
};
