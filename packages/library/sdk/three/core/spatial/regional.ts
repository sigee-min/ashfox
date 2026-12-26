import {
  regionalChunkKey,
  regionalTileKey,
  type RegionalDirty,
  type RegionalEdits,
  type RegionalPlacement,
} from '../../../spec/regionalIndex';
import { readSpatial, spatialLeaf, type SpatialBody } from '../../../spec/spatial';
import type { RegionalSource } from '../regionalSource';
import { SpatialWorld, type SpatialBudget } from './world';

let epoch = 0;

/** Request logical cells explicitly, including both owners of a seam. They survive
 * changes of camera, render LOD and visibility. Evict only after simulation leaves.
 * Await load(x,z) before querying. Failed reads reject and leave the cell unknown. */
export class RegionalSpatial extends SpatialWorld {
  private readonly pending = new Map<string, AbortController>();
  private readonly bodies = new Map<number, SpatialBody>();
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
    if (this.bodies.has(index)) return;
    const file = this.source.index.header.archetypes[index]?.files.find(
      (f) => f.role === 'spatial.json',
    );
    if (!file) throw new Error('Missing spatial archetype');
    const bytes = await this.source.file(file, signal);
    signal.throwIfAborted();
    this.bodies.set(index, readSpatial(bytes));
  }

  private async read(
    x: number,
    z: number,
    center: boolean,
    placements: Map<string, RegionalPlacement[]>,
    signal: AbortSignal,
  ) {
    const key = regionalChunkKey(this.revision.world, { level: 0, x, z });
    const tile = this.edits?.tile(key) ?? this.source.index.tiles.get(regionalTileKey(0, x, z));
    if (!tile) throw new Error('Missing spatial owner');
    const payload = this.edits?.payload(key);
    const names = center ? ['placements', 'spatial'] : ['placements'];
    const ranges = payload ? undefined : await this.source.sections(tile, names, signal);
    signal.throwIfAborted();
    function bytes(name: string) {
      const range = tile!.sections[name];
      const result =
        payload && range
          ? payload.subarray(range.offset, range.offset + range.length)
          : ranges?.get(name);
      if (!result) throw new Error('Missing spatial range');
      return result;
    }
    const owned: RegionalPlacement[] = tile.sections.placements
      ? JSON.parse(new TextDecoder().decode(bytes('placements')))
      : [];
    if (owned.length !== tile.placements) throw new Error('Incomplete placement range');
    placements.set(key, owned);
    return center ? readSpatial(bytes('spatial')) : undefined;
  }

  private async leaf(x: number, z: number, signal: AbortSignal) {
    const revision = this.revision;
    const { header } = this.source.index;
    const { bounds, archetypes } = header;
    const placements = new Map<string, RegionalPlacement[]>();
    const terrain = await this.read(x, z, true, placements, signal);
    if (!terrain) throw new Error('Missing spatial terrain');
    for (let j = Math.max(bounds.minTz, z - 1); j <= Math.min(bounds.maxTz - 1, z + 1); j++)
      for (let i = Math.max(bounds.minTx, x - 1); i <= Math.min(bounds.maxTx - 1, x + 1); i++)
        if (i !== x || j !== z) await this.read(i, j, false, placements, signal);
    const kinds = new Set<number>();
    for (const owned of placements.values())
      for (const p of owned) {
        kinds.add(p.archetype);
        for (const prop of archetypes[p.archetype]?.interior?.props ?? [])
          kinds.add(prop.archetype);
      }
    for (const index of kinds) await this.body(index, signal);
    signal.throwIfAborted();
    if (revision !== this.revision || (this.edits && this.edits.revision !== revision))
      throw new Error('Stale spatial load');
    const data = spatialLeaf(
      revision,
      { x, z },
      header,
      terrain,
      (key) => placements.get(key),
      (index) => this.bodies.get(index),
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
    } finally {
      signal?.removeEventListener('abort', cancel);
      if (this.pending.get(key) === controller) this.pending.delete(key);
    }
  }

  override evict(x: number, z: number) {
    super.evict(x, z);
    this.pending.get(regionalTileKey(0, x, z))?.abort();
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
    this.bodies.clear();
    this.edits = undefined;
  }
}
