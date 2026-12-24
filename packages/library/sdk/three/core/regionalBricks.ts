/**
 * Feeds the light and ray bricks of the shown finest tiles to the frame producers.
 *
 * Owner: three/core. The bricks are a second range read after the tile stands, so that they never
 * delay the picture: the stream starts it behind every tile, within the same bounds. A tile that
 * leaves cancels its read.
 */
import type * as THREE from 'three';

import {
  regionalTileKey,
  type RegionalHeader,
  type RegionalTileRecord,
} from '../../spec/regionalIndex';
import { worldChunkFile } from '../../spec/worldManifest';
import type { RegionalSource } from './regionalSource';
import type { RegionalRead } from './regionalStream';
import type { Phase2VoxelGiChunkInput } from './temporalCamera/frame/contracts';

interface RegionalBrickConsumer {
  readonly onChunkCommit: (chunk: Phase2VoxelGiChunkInput) => void;
  readonly onChunkUnload: (key: string) => void;
}

/** A shown tile with bricks: waiting until it has `abort`, fed once it has `input`. */
type Feed = {
  readonly tile: RegionalTileRecord;
  abort?: AbortController;
  input?: Phase2VoxelGiChunkInput;
};

const BRICKS = ['gi', 'ray'] as const;

const chunkInput = (
  root: THREE.Object3D,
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

export const createRegionalBricks = (
  source: RegionalSource,
  root: THREE.Object3D,
  consumer: () => RegionalBrickConsumer | undefined,
  onError: (error: unknown) => void,
) => {
  const feeds = new Map<string, Feed>();

  const stop = (key: string): void => {
    const feed = feeds.get(key);
    if (!feed) return;
    feeds.delete(key);
    feed.abort?.abort();
    if (feed.input) consumer()?.onChunkUnload(key);
  };
  /** Reads the bricks of a tile into its feed; a feed that left meanwhile takes nothing. */
  const read = async (key: string, feed: Feed): Promise<void> => {
    const { signal } = (feed.abort = new AbortController());
    try {
      const sections = await source.sections(feed.tile, BRICKS, signal);
      if (feeds.get(key) !== feed) return;
      feed.input = chunkInput(root, feed.tile, source.index.header, sections);
      consumer()?.onChunkCommit(feed.input);
    } catch (error) {
      if (feeds.get(key) !== feed) return;
      feeds.delete(key);
      onError(error);
    }
  };

  return {
    /** Makes the fed and waiting tiles exactly the shown finest ones. */
    sync(shown: readonly RegionalTileRecord[]): void {
      if (!consumer()) return;
      const near = new Map(
        shown
          .filter((tile) => tile.sections.gi)
          .map((tile) => [regionalTileKey(tile.level, tile.x, tile.z), tile]),
      );
      for (const key of [...feeds.keys()]) if (!near.has(key)) stop(key);
      for (const [key, tile] of near) if (!feeds.has(key)) feeds.set(key, { tile });
    },
    /** The read that has waited longest. */
    next(): RegionalRead | undefined {
      for (const [key, feed] of feeds) {
        if (feed.abort) continue;
        const { sections } = feed.tile;
        const bytes = BRICKS.reduce((sum, name) => sum + (sections[name]?.length ?? 0), 0);
        return { bytes, start: () => read(key, feed) };
      }
      return undefined;
    },
    resident: (): readonly Phase2VoxelGiChunkInput[] =>
      [...feeds.values()].flatMap((feed) => (feed.input ? [feed.input] : [])),
    dispose(): void {
      for (const key of [...feeds.keys()]) stop(key);
    },
  };
};
