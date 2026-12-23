/**
 * The texture files of a regional world: the PNG sheets the tiles name, their KTX2 arrays and the
 * descriptor, in the shape the SDKs read today.
 *
 * The layers come from the writer's own index, so no tile is read back.
 */
import { constants, zstdCompressSync } from 'node:zlib';
import type { TerrainLayerIndex } from '@ashfox/engine-core/exports/world';
import { WORLD_TERRAIN_ARRAY_PROFILE } from '../../../../library/sdk/spec/worldDelivery';
import { digest } from '../../shared/digest';
import type { Artifact } from '../contract';
import {
  TERRAIN_ARRAY_SLOT_SPECS,
  finalizeTerrainArrayArtifacts,
  mergeKtx2ArrayBatches,
  sliceSlotLayers,
} from '../delivery/terrainArrays';

/** The Basis encoder; a `TerrainPoolWorker` is one. */
export interface KtxEncoder {
  readonly send: (message: {
    readonly kind: 'encode';
    readonly tilePx: number;
    readonly srgb: boolean;
    readonly normalRenorm: boolean;
    readonly uastcLevel: number;
    readonly rdoScalar: number;
    readonly layers: readonly Uint8Array[];
  }) => Promise<Uint8Array>;
}

const compress = (raw: Uint8Array): Uint8Array => {
  const level = WORLD_TERRAIN_ARRAY_PROFILE.zstdLevel;
  const params = { [constants.ZSTD_c_compressionLevel]: level };
  return new Uint8Array(zstdCompressSync(raw, { params }));
};

export const regionalTextures =
  (encoder: KtxEncoder) =>
  async (sheets: readonly Artifact[], index: TerrainLayerIndex): Promise<readonly Artifact[]> => {
    const { uastcLevel, rdoScalar } = WORLD_TERRAIN_ARRAY_PROFILE;
    const { tilePx, layerCount, mipLevels } = index;
    const encoded = [];
    for (const slot of TERRAIN_ARRAY_SLOT_SPECS) {
      const sourcePath = slot.sourcePath.replace('chunks/', '');
      const outputPath = slot.outputPath.replace('chunks/', '');
      const sheet = sheets.find((file) => file.path === sourcePath)!.bytes;
      const { srgb, normalRenorm } = slot;
      const shared = { kind: 'encode' as const, tilePx, srgb, normalRenorm, uastcLevel, rdoScalar };
      const batches = await Promise.all(
        sliceSlotLayers(sheet, index).map((rgba) => encoder.send({ ...shared, layers: [rgba] })),
      );
      const bytes = mergeKtx2ArrayBatches(batches, layerCount, tilePx, compress, mipLevels);
      const spec = { ...slot, sourcePath, outputPath };
      encoded.push({ spec, sourceSha256: digest(sheet), bytes });
    }
    return [...sheets, ...finalizeTerrainArrayArtifacts(index, encoded).artifacts];
  };
