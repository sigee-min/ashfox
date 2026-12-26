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
import type { RegionalSource } from './regionalSource';
import type { RegionalRead } from './regionalStream';
import type {
  Phase2VoxelGiChunkInput,
  Phase2ProducerBundle,
} from './temporalCamera/frame/contracts';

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
  const key = regionalTileKey(tile.level, tile.x, tile.z);
  root.updateWorldMatrix(true, false);
  // A payload is read by the name of its tile section.
  const [giBinPath, rayBinPath] = BRICKS;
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
    readBytes: async (path) => sections.get(path),
  };
};

class RegionalBricks {
  private readonly feeds = new Map<string, Feed>();

  constructor(
    private readonly source: RegionalSource,
    private readonly root: THREE.Object3D,
    private readonly consumer: () => RegionalBrickConsumer | undefined,
    private readonly onError: (error: unknown) => void,
  ) {}

  /** Makes the fed and waiting tiles exactly the shown finest ones. */
  sync(shown: readonly RegionalTileRecord[]): void {
    if (!this.consumer()) return;
    const near = new Map(
      shown
        .filter((tile) => tile.sections.gi)
        .map((tile) => [regionalTileKey(tile.level, tile.x, tile.z), tile]),
    );
    for (const key of [...this.feeds.keys()]) if (!near.has(key)) this.stop(key);
    for (const [key, tile] of near) if (!this.feeds.has(key)) this.feeds.set(key, { tile });
  }

  async prepare(
    tile: RegionalTileRecord,
    sections: ReadonlyMap<string, Uint8Array>,
    producer: Phase2ProducerBundle,
  ) {
    const input = chunkInput(this.root, tile, this.source.index.header, sections);
    const { key } = input;
    const feed = this.feeds.get(key);
    const gi = producer.voxelGi;
    const [light, ray] = await Promise.all([gi?.decodeChunk?.(input), gi?.decodeRayChunk?.(input)]);
    return {
      current: () => this.feeds.get(key) === feed && producer.voxelGi === gi,
      publish: () => {
        if (!feed) return;
        feed.abort?.abort();
        this.feeds.set(key, { tile, input });
        producer.onChunkCommit(input, { light, ray });
      },
    };
  }

  /** The read that has waited longest. */
  readonly next = (): RegionalRead | undefined => {
    for (const [key, feed] of this.feeds) {
      if (feed.abort || feed.input) continue;
      const { sections } = feed.tile;
      const bytes = BRICKS.reduce((sum, name) => sum + (sections[name]?.length ?? 0), 0);
      return { bytes, start: () => this.read(key, feed) };
    }
    return undefined;
  };

  readonly resident = (): readonly Phase2VoxelGiChunkInput[] =>
    [...this.feeds.values()].flatMap((feed) => (feed.input ? [feed.input] : []));

  dispose(): void {
    for (const key of [...this.feeds.keys()]) this.stop(key);
  }

  private stop(key: string): void {
    const feed = this.feeds.get(key);
    if (!feed) return;
    this.feeds.delete(key);
    feed.abort?.abort();
    if (feed.input) this.consumer()?.onChunkUnload(key);
  }

  /** Reads the bricks of a tile into its feed; a feed that left meanwhile takes nothing. */
  private async read(key: string, feed: Feed): Promise<void> {
    const { signal } = (feed.abort = new AbortController());
    try {
      const sections = await this.source.sections(feed.tile, BRICKS, signal);
      if (this.feeds.get(key) !== feed) return;
      feed.input = chunkInput(this.root, feed.tile, this.source.index.header, sections);
      this.consumer()?.onChunkCommit(feed.input);
    } catch (error) {
      if (this.feeds.get(key) !== feed) return;
      this.feeds.delete(key);
      this.onError(error);
    }
  }
}

export const createRegionalBricks = (
  source: RegionalSource,
  root: THREE.Object3D,
  consumer: () => RegionalBrickConsumer | undefined,
  onError: (error: unknown) => void,
) => new RegionalBricks(source, root, consumer, onError);
