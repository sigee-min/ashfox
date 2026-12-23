/**
 * Feeds the light and ray bricks of the shown finest tiles to the frame producers.
 *
 * Owner: three/core. The bricks are a second range read after the tile stands, so that they never
 * delay the picture; a tile that leaves cancels its read.
 */
import type * as THREE from 'three';

import {
  regionalTileKey,
  type RegionalHeader,
  type RegionalTileRecord,
} from '../../spec/regionalIndex';
import { worldChunkFile } from '../../spec/worldManifest';
import type { RegionalSource } from './regionalSource';
import type { Phase2VoxelGiChunkInput } from './temporalCamera/frame/contracts';

export interface RegionalBrickConsumer {
  readonly onChunkCommit: (chunk: Phase2VoxelGiChunkInput) => void;
  readonly onChunkUnload: (key: string) => void;
}

export const createRegionalBricks = (
  source: RegionalSource,
  root: THREE.Object3D,
  consumer: () => RegionalBrickConsumer | undefined,
  onError: (error: unknown) => void,
) => {
  const feeds = new Map<string, { abort: AbortController; input?: Phase2VoxelGiChunkInput }>();

  const inputOf = (
    tile: RegionalTileRecord,
    { blockMeters, tileBlocks }: RegionalHeader,
    sections: ReadonlyMap<string, Uint8Array>,
  ): Phase2VoxelGiChunkInput => {
    const side = tileBlocks * blockMeters;
    const boundsMin = [tile.x * side, tile.minTick * 0.5 * blockMeters, tile.z * side] as const;
    const boundsMax = [
      (tile.x + 1) * side,
      tile.maxTick * 0.5 * blockMeters,
      (tile.z + 1) * side,
    ] as const;
    const giBinPath = worldChunkFile(tile.x, tile.z, 'gi');
    const rayBinPath = worldChunkFile(tile.x, tile.z, 'ray');
    const key = regionalTileKey(tile.level, tile.x, tile.z);
    root.updateWorldMatrix(true, false);
    return {
      key,
      cx: tile.x,
      cz: tile.z,
      boundsMin,
      boundsMax,
      root,
      meta: { cx: tile.x, cz: tile.z, boundsMin, boundsMax, giBinPath, rayBinPath },
      worldMatrix: root.matrixWorld.clone(),
      giBinPath,
      rayBinPath,
      readBytes: async (path) => sections.get(path === giBinPath ? 'gi' : 'ray'),
    };
  };

  const stop = (key: string): void => {
    const feed = feeds.get(key);
    if (!feed) return;
    feeds.delete(key);
    feed.abort.abort();
    if (feed.input) consumer()?.onChunkUnload(key);
  };

  return {
    /** Makes the fed tiles exactly the shown finest ones. */
    sync(shown: readonly RegionalTileRecord[]): void {
      if (!consumer()) return;
      const near = new Map(
        shown
          .filter((tile) => tile.sections.gi)
          .map((tile) => [regionalTileKey(tile.level, tile.x, tile.z), tile]),
      );
      for (const key of [...feeds.keys()]) if (!near.has(key)) stop(key);
      for (const [key, tile] of near) {
        if (feeds.has(key)) continue;
        const feed: { abort: AbortController; input?: Phase2VoxelGiChunkInput } = {
          abort: new AbortController(),
        };
        feeds.set(key, feed);
        void source.sections(tile, ['gi', 'ray'], feed.abort.signal).then(
          (sections) => {
            if (feeds.get(key) !== feed) return;
            feed.input = inputOf(tile, source.index.header, sections);
            consumer()?.onChunkCommit(feed.input);
          },
          (error: unknown) => {
            if (feeds.get(key) !== feed) return;
            feeds.delete(key);
            onError(error);
          },
        );
      }
    },
    resident: (): readonly Phase2VoxelGiChunkInput[] =>
      [...feeds.values()].flatMap((feed) => (feed.input ? [feed.input] : [])),
    dispose(): void {
      for (const key of [...feeds.keys()]) stop(key);
    },
  };
};
