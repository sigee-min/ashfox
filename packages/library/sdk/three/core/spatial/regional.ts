import { voxelResult } from '../../../spec/voxelRecords';
import type { VoxelContacts } from '../voxel/contacts';
import type { SpatialInstance } from '../../../spec/spatial';
import {
  regionalChunkKey,
  regionalTileKey,
  type RegionalPlacement,
} from '../../../spec/regionalIndex';
import { readSpatial, spatialLeaf, spatialOwners, type SpatialBody } from '../../../spec/spatial';
import { regionalPlacements, type RegionalSource } from '../regionalSource';
import { combineTrees, type SpatialTree } from './tree';
import { SpatialWorld, terrainCoverage, type SpatialBudget } from './world';

async function regionalBody(source: RegionalSource, index: number, signal: AbortSignal) {
  const file = source.index.header.archetypes[index]?.files.find((f) => f.role === 'spatial.json');
  if (!file) throw new Error('Missing spatial archetype');
  return source.residency.acquire('spatial/' + file.sha256, file.bytes * 4, signal, async (scope) =>
    readSpatial(await source.file(file, scope)),
  );
}

let epoch = 0;

/** Request logical cells explicitly, including both owners of a seam. They survive
 * changes of camera, render LOD and visibility. Evict only after simulation leaves.
 * Await load(x,z) before querying. Failed reads reject and leave the cell unknown. */
export class RegionalSpatial extends SpatialWorld {
  private readonly pending = new Map<string, AbortController>();
  private readonly pins = new Map<string, AbortController>();
  private readonly installed = new Map<string, () => void>();
  private contacts?: VoxelContacts;
  reindex(contacts: VoxelContacts) {
    this.contacts = contacts;
    const runtime = contacts.runtime,
      meters = this.blockMeters;
    this.available = (sweep, stop) => terrainCoverage(runtime.abi, sweep, meters, stop);
    this.captureCoverage = () => {
      const api = runtime.abi;
      const pin = voxelResult(api.pin());
      try {
        const revision = runtime.pinQueries();
        return {
          read: (sweep, stop) => terrainCoverage(api, sweep, meters, stop, pin),
          revision,
          release: () => {
            api.release(pin);
            revision.release();
          },
        };
      } catch (error) {
        api.release(pin);
        throw error;
      }
    };
    for (const refresh of this.installed.values()) refresh();
  }
  private closed = false;
  constructor(
    private readonly source: RegionalSource,
    world: string,
    private readonly bodyCount: number,
    budget?: SpatialBudget,
  ) {
    const { blockMeters, tileBlocks } = source.index.header;
    super(
      Object.freeze({
        world,
        generation: ++epoch,
        baseDigest: source.generation,
        revision: 0,
      }),
      blockMeters,
      tileBlocks,
      budget,
    );
  }

  private async owners(x: number, z: number, signal: AbortSignal) {
    const source = this.source;
    const { header, tiles } = source.index;
    const placements = new Map<string, readonly RegionalPlacement[]>();
    const bodies = new Map<number, SpatialBody>();
    const owners: Promise<void>[] = [];
    const kinds = new Map<number, Promise<SpatialBody>>();
    const requireBody = (index: number) => {
      if (!kinds.has(index)) kinds.set(index, regionalBody(source, index, signal));
    };
    const read = async (i: number, j: number) => {
      const key = regionalChunkKey(this.revision.world, {
        level: 0,
        x: i,
        z: j,
      });
      const tile = tiles.get(regionalTileKey(0, i, j));
      if (!tile) throw new Error('Missing spatial owner');
      const owned = await regionalPlacements(source, tile, signal);
      placements.set(key, owned);
    };
    for (const owner of spatialOwners({ x, z }, header)) owners.push(read(owner.x, owner.z));
    await Promise.all(owners);
    for (const owned of placements.values()) for (const p of owned) requireBody(p.archetype);
    await Promise.all(
      [...kinds].map(async ([index, task]) => {
        bodies.set(index, await task);
      }),
    );
    return { placements, bodies };
  }

  private async leaf(x: number, z: number, signal: AbortSignal) {
    const source = this.source;
    const revision = this.revision;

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
          return readSpatial(bytes, true);
        },
      ),
      this.owners(x, z, signal),
    ]);
    signal.throwIfAborted();
    if (terrain.media?.some((m) => m.body >= this.bodyCount))
      throw new Error('Missing water profile');
    if (revision !== this.revision) throw new Error('Stale spatial load');
    const data = spatialLeaf(
      revision,
      { x, z },
      header,
      terrain,
      (key) => placements.get(key),
      (index) => bodies.get(index),
    );
    if (!data) throw new Error('Incomplete spatial leaf');
    return data;
  }
  private collisionIndex(x: number, z: number, data: readonly SpatialInstance[]) {
    // Instances are local to this leaf. Preserve each immutable subtree so a
    // single edit never rebuilds terrain and every neighbouring placement.
    const base = new Map(data.map((item) => [item, this.buildLeaf(x, z, [item])]));
    const leaf = this.buildLeaf(x, z, []);
    const refresh = (initial = false) => {
      if (!initial && !this.contacts?.affects(data)) return;
      const trees: SpatialTree[] = [];
      const current = this.contacts?.instances(data) ?? data;
      leaf.rooms.clear();
      for (const item of current) {
        const part = base.get(item) ?? this.buildLeaf(x, z, [item]);
        if (part.tree) trees.push(part.tree);
        for (const [id, room] of part.rooms) leaf.rooms.set(id, room);
      }
      leaf.tree = combineTrees(trees);
    };
    refresh(true);
    return { leaf, refresh };
  }
  private publishCell(x: number, z: number, data: readonly SpatialInstance[]) {
    const key = regionalTileKey(0, x, z);
    const { leaf, refresh } = this.collisionIndex(x, z, data);
    this.installed.set(key, refresh);
    this.installLeaf(leaf);
  }

  private readonly cameraCells = new Map<string, [number, number]>();
  // A render camera can move outside the explicitly loaded gameplay ring.
  // Pin only wet leaves touched by its point probe, including seam neighbours.
  cameraMedium(origin: SpatialInstance['root']['pos']) {
    if (this.closed || !origin.every(Number.isFinite)) return;
    const { tiles } = this.source.index;
    const x0 = Math.ceil(origin[0] / this.side) - 1,
      x1 = Math.floor(origin[0] / this.side);
    const z0 = Math.ceil(origin[2] / this.side) - 1,
      z1 = Math.floor(origin[2] / this.side);
    for (const [x, z] of this.cameraCells.values())
      if (x < x0 || x > x1 || z < z0 || z > z1) this.evict(x, z);
    if (Math.max(Math.abs(x0), Math.abs(x1), Math.abs(z0), Math.abs(z1)) > 2147483647) return;
    const cells: [number, number][] = [];
    for (let z = z0; z <= z1; z++) for (let x = x0; x <= x1; x++) cells.push([x, z]);
    if (
      !cells.some(
        ([x, z]) =>
          ((tiles.get(regionalTileKey(0, x, z))?.water.at(-1) ?? -Infinity) * this.blockMeters) /
            2 >=
          origin[1],
      )
    )
      return;
    for (const [x, z] of cells) {
      const key = regionalTileKey(0, x, z);
      const tile = tiles.get(key);
      if (!tile) continue;
      if (this.installed.has(key) || this.pending.has(key) || this.cameraCells.has(key)) continue;
      this.cameraCells.set(key, [x, z]);
      void this.loadCell(x, z).catch(() => {
        /* Unavailable until the next camera visit. */
      });
    }
    return this.mediumAt(origin);
  }
  load(x: number, z: number, signal?: AbortSignal) {
    this.cameraCells.delete(regionalTileKey(0, x, z));
    return this.loadCell(x, z, signal);
  }

  private async loadCell(x: number, z: number, signal?: AbortSignal) {
    signal?.throwIfAborted();
    if (this.closed) throw new Error('Disposed spatial world');
    const key = regionalTileKey(0, x, z);
    this.pending.get(key)?.abort();
    const controller = new AbortController();
    this.pending.set(key, controller);
    const cancel = () => controller.abort();
    signal?.addEventListener('abort', cancel, { once: true });
    try {
      const data = await this.leaf(x, z, controller.signal);
      controller.signal.throwIfAborted();
      this.writable();
      this.publishCell(x, z, data);
      this.pins.get(key)?.abort();
      this.pins.set(key, controller);
    } finally {
      if (this.pins.get(key) !== controller) controller.abort();
      signal?.removeEventListener('abort', cancel);
      if (this.pending.get(key) === controller) this.pending.delete(key);
    }
  }

  /** A dry edit can commit locally. Opening a wetted wall requires a new
   * connected extent and its matching optical mesh at the same revision. */
  dryEdit([x, y, z]: SpatialInstance['root']['pos']) {
    const { header, tiles } = this.source.index;
    const side = header.tileBlocks;
    let wet = false;
    for (const tx of new Set([Math.floor((x - 1) / side), Math.floor((x + 1) / side)]))
      for (const tz of new Set([Math.floor((z - 1) / side), Math.floor((z + 1) / side)])) {
        const tile = tiles.get(regionalTileKey(0, tx, tz));
        if (tile && (tile.water.at(-1) ?? -Infinity) >= 2 * y) wet = true;
      }
    if (!wet) return true;
    const m = this.blockMeters,
      half = m / 2;
    const answer = this.query({
      origin: [(x + 0.5) * m, (y + 0.5) * m, (z + 0.5) * m],
      probe: { kind: 'box', half: [half, half, half] },
      path: { kind: 'overlap' },
      layers: ['water'],
      limit: 1,
    });
    if (answer.status !== 'hit') return answer.status === 'miss';
    // Removing a submerged addition restores its original water interval.
    return (
      this.query({
        origin: [(x + 0.5) * m, (y + 0.5) * m, (z + 0.5) * m],
        probe: { kind: 'point' },
        path: { kind: 'overlap' },
        layers: ['water'],
        limit: 1,
      }).status === 'hit'
    );
  }

  override evict(x: number, z: number) {
    super.evict(x, z);
    const key = regionalTileKey(0, x, z);
    this.cameraCells.delete(key);
    this.installed.delete(key);
    this.pending.get(key)?.abort();
    this.pins.get(key)?.abort();
    this.pins.delete(key);
  }

  override dispose() {
    super.dispose();
    this.closed = true;
    this.installed.clear();
    this.contacts = undefined;
    this.available = undefined;
    for (const controller of this.pending.values()) controller.abort();
    this.pending.clear();
    for (const pin of this.pins.values()) pin.abort();
    this.pins.clear();
  }
}
