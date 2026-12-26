import {
  regionalChunkKey,
  regionalTileKey,
  type RegionalDirty,
  type RegionalEdits,
  type RegionalPlacement,
} from '../../../spec/regionalIndex';
import { readSpatial, spatialLeaf, type SpatialBody } from '../../../spec/spatial';
import { regionalPlacements, type RegionalSource } from '../regionalSource';
import { SpatialWorld, type SpatialBudget } from './world';

let epoch = 0;

/** Request logical cells explicitly, including both owners of a seam. They survive
 * changes of camera, render LOD and visibility. Evict only after simulation leaves.
 * Await load(x,z) before querying. Failed reads reject and leave the cell unknown. */
export class RegionalSpatial extends SpatialWorld {
  private readonly pending = new Map<string, AbortController>();
  private readonly pins = new Map<string, AbortController>();
  private edits?: RegionalEdits;
  private closed = false;
  constructor(
    private readonly source: RegionalSource,
    world: string,
    budget?: SpatialBudget,
  ) {
    const { blockMeters, tileBlocks } = source.index.header;
    super(
      Object.freeze({ world, generation: ++epoch, baseDigest: source.generation, revision: 0 }),
      blockMeters,
      tileBlocks,
      budget,
    );
  }

  private async body(index: number, signal: AbortSignal) {
    const { source } = this;
    const file = source.index.header.archetypes[index]?.files.find(
      (f) => f.role === 'spatial.json',
    );
    if (!file) throw new Error('Missing spatial archetype');
    return source.residency.acquire(
      'spatial/' + file.sha256,
      file.bytes * 4,
      signal,
      async (scope) => readSpatial(await source.file(file, scope)),
    );
  }

  private async owners(x: number, z: number, signal: AbortSignal) {
    const { header, tiles } = this.source.index;
    const { bounds, archetypes } = header;
    const placements = new Map<string, readonly RegionalPlacement[]>();
    const bodies = new Map<number, SpatialBody>();
    const owners: Promise<void>[] = [];
    const kinds = new Map<number, Promise<SpatialBody>>();
    const requireBody = (index: number) => {
      if (!kinds.has(index)) kinds.set(index, this.body(index, signal));
    };
    const read = async (i: number, j: number) => {
      const key = regionalChunkKey(this.revision.world, { level: 0, x: i, z: j });
      const tile = tiles.get(regionalTileKey(0, i, j));
      if (!tile) throw new Error('Missing spatial owner');
      const owned = await regionalPlacements(this.source, tile, signal);
      placements.set(key, owned);
    };
    for (let j = Math.max(bounds.minTz, z - 1); j <= Math.min(bounds.maxTz - 1, z + 1); j++)
      for (let i = Math.max(bounds.minTx, x - 1); i <= Math.min(bounds.maxTx - 1, x + 1); i++)
        owners.push(read(i, j));
    await Promise.all(owners);
    for (const owned of placements.values())
      for (const p of owned) {
        requireBody(p.archetype);
        for (const prop of archetypes[p.archetype]?.interior?.props ?? [])
          requireBody(prop.archetype);
      }
    await Promise.all(
      [...kinds].map(async ([index, task]) => {
        bodies.set(index, await task);
      }),
    );
    return { placements, bodies };
  }

  private async leaf(x: number, z: number, signal: AbortSignal) {
    const revision = this.revision;
    const { source } = this;
    const { header, tiles } = source.index;
    const tile = tiles.get(regionalTileKey(0, x, z));
    const section = tile?.sections.spatial;
    if (!tile || !section) throw new Error('Missing spatial terrain');
    const [terrain, { placements, bodies }] = await Promise.all([
      source.residency.acquire(
        'spatial/' + section.sha256,
        section.length * 4,
        signal,
        async (scope) => {
          const bytes = (await source.sections(tile, ['spatial'], scope)).get('spatial');
          if (!bytes) throw new Error('Missing spatial range');
          return readSpatial(bytes);
        },
      ),
      this.owners(x, z, signal),
    ]);
    signal.throwIfAborted();
    if (revision !== this.revision || (this.edits && this.edits.revision !== revision))
      throw new Error('Stale spatial load');
    const data = spatialLeaf(
      revision,
      { x, z },
      header,
      terrain,
      (key) => placements.get(key),
      (index) => bodies.get(index),
    );
    if (!data) throw new Error('Incomplete spatial leaf');
    this.publish(x, z, data);
  }

  async load(x: number, z: number, signal?: AbortSignal) {
    signal?.throwIfAborted();
    if (this.closed) throw new Error('Disposed spatial world');
    const key = regionalTileKey(0, x, z);
    this.pending.get(key)?.abort();
    const controller = new AbortController();
    this.pending.set(key, controller);
    const cancel = () => controller.abort();
    signal?.addEventListener('abort', cancel, { once: true });
    try {
      await this.leaf(x, z, controller.signal);
      this.pins.get(key)?.abort();
      this.pins.set(key, controller);
    } finally {
      if (this.pins.get(key) !== controller) controller.abort();
      signal?.removeEventListener('abort', cancel);
      if (this.pending.get(key) === controller) this.pending.delete(key);
    }
  }

  override evict(x: number, z: number) {
    super.evict(x, z);
    const key = regionalTileKey(0, x, z);
    this.pending.get(key)?.abort();
    this.pins.get(key)?.abort();
    this.pins.delete(key);
  }

  /** Commit the exact ranges returned by RegionalEdits at the same frame boundary.
   * An edited leaf stays unknown until load has verified all its dependencies. */
  commit(edits: RegionalEdits, swap: () => readonly RegionalDirty[]) {
    this.writable();
    const dirty = swap();
    this.advance(edits.revision, dirty);
    this.edits = edits;
    for (const controller of this.pending.values()) controller.abort();
    return dirty;
  }

  override dispose() {
    super.dispose();
    this.closed = true;
    for (const controller of this.pending.values()) controller.abort();
    this.pending.clear();
    for (const pin of this.pins.values()) pin.abort();
    this.pins.clear();
    this.edits = undefined;
  }
}
