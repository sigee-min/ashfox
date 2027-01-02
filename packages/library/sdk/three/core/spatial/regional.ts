import type { SimulationModule } from '../../../spec/simulation';
import { voxelInput, voxelResult } from '../../../spec/voxelRecords';
import type { VoxelRuntime } from '../voxel/runtime';
import type { VoxelContacts } from '../voxel/contacts';
import { connectedWater, measureAcousticRoom, surfaceLight } from '../../../spec/acoustics';
import type { SpatialInstance, SpatialPoint } from '../../../spec/spatial';
import {
  regionalChunkKey,
  regionalTileKey,
  type RegionalScene,
  type RegionalPlacement,
} from '../../../spec/regionalIndex';
import { readSpatial, spatialLeaf, spatialOwners, type SpatialBody } from '../../../spec/spatial';
import { regionalPlacements, regionalVoxelBytes, type RegionalSource } from '../regionalSource';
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

export type RegionId = readonly [number, number];
export type PinStatus = 'requested' | 'ready' | 'unavailable' | 'over-budget';
export interface PinSet {
  readonly status: PinStatus;
  keep_loaded(ids: readonly RegionId[]): Promise<PinStatus>;
  release(): Promise<PinStatus>;
}

type RegionLoad = (
  pins: ReadonlySet<string>,
  scope: AbortSignal,
) => Promise<(accepted: boolean) => void>;

function regionalPinCatalog(source: RegionalSource) {
  const catalog: number[] = [];
  for (const t of source.index.tiles.values()) {
    if (t.level || !t.sections.spatial) continue;
    let bytes = 0;
    for (const name of ['spatial', 'placements', 'height', 'nav', 'sub'] as const)
      bytes += t.sections[name]?.length ?? 0;
    const packs = t.voxels ? regionalVoxelBytes(t.voxels) : 0;
    catalog.push(
      t.x,
      t.z,
      Math.min(bytes, 0xffffffff),
      t.voxels?.bricks.length ?? 0,
      Math.min(packs, 0xffffffff),
    );
  }
  return catalog;
}

function regionPlanner(source: RegionalSource, module: SimulationModule, concurrency: number) {
  const abi = new WebAssembly.Instance(module).exports as WebAssembly.Exports & VoxelRuntime['abi'];
  const catalog = regionalPinCatalog(source);
  return (previous: ReadonlyMap<string, RegionId>, sets: Iterable<readonly RegionId[]>) => {
    const input = catalog.slice();
    for (const [x, z] of previous.values()) input.push(x, z);
    for (const ids of sets)
      for (const id of ids) {
        if (!Array.isArray(id) || id.length !== 2 || (id[0] | 0) !== id[0] || (id[1] | 0) !== id[1])
          return 'unavailable';
        input.push(id[0], id[1]);
      }
    const data = new Int32Array(input);
    const result = voxelInput(abi, new Uint8Array(data.buffer)).regions(
      catalog.length / 5,
      previous.size,
      Math.min(0xffffffff, source.residency.limit),
      concurrency,
    );
    if (result < 0) return result === -5 ? 'over-budget' : 'unavailable';
    const words = new Int32Array(abi.memory.buffer, result);
    const keys = new Map<string, RegionId>();
    for (let i = 0; i < words[0]!; i++) {
      const x = words[3 + i * 2]!,
        z = words[4 + i * 2]!;
      keys.set(regionalTileKey(0, x, z), [x, z]);
    }
    return { keys, concurrency: words[1]! };
  };
}

/** Request logical cells explicitly, including both owners of a seam. They survive
 * changes of camera, render LOD and visibility. Evict only after simulation leaves.
 * Await load(x,z) before querying. Failed reads reject and leave the cell unknown. */
export class RegionalSpatial extends SpatialWorld {
  private regions?: ReturnType<typeof regionPlanner>;
  private swap?: RegionLoad;
  private interests = new Map<PinSet, readonly RegionId[]>();
  private retained = new Map<string, RegionId>();
  private serial = Promise.resolve();
  private readonly life = new AbortController();

  bindRegions(module: SimulationModule, swap: RegionLoad, concurrency = 4) {
    this.regions = regionPlanner(this.source, module, concurrency);
    this.swap = swap;
  }

  pinSet(): PinSet {
    let status: PinStatus = 'ready';
    let pending: AbortController | undefined;
    let released = false;
    const replace = async (ids: readonly RegionId[], release: boolean): Promise<PinStatus> => {
      if (released || this.closed || !Array.isArray(ids)) return 'unavailable';
      released = release;
      pending?.abort();
      const ticket = (pending = new AbortController());
      status = 'requested';
      const scope = AbortSignal.any([ticket.signal, this.life.signal]);
      const copy = ids.map((id) => (Array.isArray(id) ? ([...id] as [number, number]) : id));
      const work = this.serial.then(async () => {
        if (scope.aborted) return 'unavailable' as const;
        const result = await this.replacePins(handle, copy, scope);
        if (pending === ticket) {
          pending = undefined;
          status = result;
          released = release && result === 'ready';
        }
        return result;
      });
      this.serial = work.then(() => {});
      return work;
    };
    const life = this.life.signal;
    const handle: PinSet = {
      get status() {
        return life.aborted ? 'unavailable' : status;
      },
      keep_loaded: (ids) => replace(ids, false),
      release: () => replace([], true),
    };
    return handle;
  }

  private async replacePins(
    handle: PinSet,
    ids: readonly RegionId[],
    scope: AbortSignal,
  ): Promise<PinStatus> {
    if (!this.regions || !this.swap) return 'unavailable';
    const sets = new Map(this.interests);
    if (ids.length) sets.set(handle, ids);
    else sets.delete(handle);
    const staged = new Map<string, AbortController>();
    try {
      const plan = this.regions(this.retained, sets.values());
      if (typeof plan === 'string') return plan;
      const { keys, concurrency } = plan;
      const missing = [...keys].filter(([k]) => !this.installed.has(k));
      const rows = new Map<string, readonly SpatialInstance[]>();
      const revision = this.revision;
      const read = async () => {
        while (missing.length) {
          scope.throwIfAborted();
          const [key, [x, z]] = missing.shift()!;
          const owner = new AbortController();
          staged.set(key, owner);
          const cancel = () => owner.abort();
          scope.addEventListener('abort', cancel, { once: true });
          try {
            rows.set(key, await this.leaf(x, z, owner.signal));
          } finally {
            scope.removeEventListener('abort', cancel);
          }
        }
      };
      try {
        await Promise.all(Array.from({ length: concurrency }, read));
      } finally {
        missing.length = 0;
      }
      scope.throwIfAborted();
      this.writable();
      if (revision !== this.revision) return 'unavailable';
      if (keys.size !== this.retained.size || [...keys.keys()].some((k) => !this.retained.has(k))) {
        const commit = await this.swap(new Set(keys.keys()), scope);
        const accepted = !scope.aborted && revision === this.revision;
        commit(accepted);
        if (!accepted) return 'unavailable';
      }
      for (const [key, [x, z]] of keys) {
        this.cameraCells.delete(key);
        const data = rows.get(key);
        if (data) {
          this.publishCell(x, z, data);
          this.pins.set(key, staged.get(key)!);
          staged.delete(key);
        }
      }
      const old = this.retained;
      this.retained = keys;
      this.interests = sets;
      for (const [key, [x, z]] of old) if (!keys.has(key)) this.evict(x, z);
      return 'ready';
    } catch (e) {
      return e instanceof Error && /budget|capacity|refused \(-5\)/i.test(e.message)
        ? 'over-budget'
        : 'unavailable';
    } finally {
      for (const owner of staged.values()) owner.abort();
    }
  }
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
      new Set(source.index.header.authoredLayers),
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
  // The six 24 m listener rays share the same bounded neighbourhood as the eye.
  observeEnvironment(origin: SpatialInstance['root']['pos']) {
    if (this.closed || !origin.every(Number.isFinite)) return;
    const { tiles } = this.source.index;
    const reach = Math.min(24, this.side * 0.5);
    const x0 = Math.floor((origin[0] - reach) / this.side),
      x1 = Math.floor((origin[0] + reach) / this.side);
    const z0 = Math.floor((origin[2] - reach) / this.side),
      z1 = Math.floor((origin[2] + reach) / this.side);
    for (const [x, z] of this.cameraCells.values())
      if (x < x0 || x > x1 || z < z0 || z > z1) this.evict(x, z);
    if (Math.max(Math.abs(x0), Math.abs(x1), Math.abs(z0), Math.abs(z1)) > 2147483647) return;
    for (let z = z0; z <= z1; z++)
      for (let x = x0; x <= x1; x++) {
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
    if (this.retained.has(regionalTileKey(0, x, z))) return;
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
    this.life.abort();
    this.retained.clear();
    this.interests.clear();
    this.regions = undefined;
    this.swap = undefined;
    this.installed.clear();
    this.contacts = undefined;
    this.available = undefined;
    for (const controller of this.pending.values()) controller.abort();
    this.pending.clear();
    for (const pin of this.pins.values()) pin.abort();
    this.pins.clear();
  }
}

/** Light at a point. The channels are absent while no projection matches the geometry. */
type PointLight = { rain: number; sky?: number; block?: number };
type EnvironmentLight = (p: SpatialPoint) => PointLight | undefined;
type Held = { sky: number; block: number; lit: { sky: number; block: number } };

function readLight(
  spatial: RegionalSpatial,
  point: SpatialPoint,
  camera: boolean,
  light: EnvironmentLight,
  held: Held | undefined,
) {
  const field = light(point);
  const rain = field?.rain ?? 0;
  // A reading without matching light is not darkness: the last one stands.
  const sky = field?.sky ?? held?.sky ?? rain;
  const block = field?.block ?? held?.block ?? 0;
  // Exposure reads the surfaces in view; open air needs no casts.
  const around =
    camera && !(rain && sky >= 1)
      ? surfaceLight(spatial, point, (p) => {
          const found = light(p);
          return found?.sky === undefined ? undefined : { sky: found.sky, block: found.block! };
        })
      : undefined;
  const lit = (around === null ? held?.lit : around) ?? { sky, block };
  return { rain, sky, block, lit };
}

function readEnvironment(
  spatial: RegionalSpatial,
  scene: RegionalScene,
  point: SpatialPoint,
  camera: boolean,
  reach: number,
  light: EnvironmentLight,
  held: Held | undefined,
) {
  const medium = camera ? spatial.observeEnvironment(point) : spatial.mediumAt(point);
  const room = measureAcousticRoom(spatial, scene.soundscape.acoustics, point);
  const { rain, sky, block, lit } = readLight(spatial, point, camera, light, held);
  const openness = Math.max(sky, room.openness);
  const waterMeters = medium?.weight ? 0 : connectedWater(spatial, point, reach);
  return {
    ...room,
    medium,
    waterMeters,
    sky,
    block,
    lit,
    rain,
    openness,
    inside: !rain,
    epoch: spatial.epoch,
    revision: spatial.revision,
    point,
    reset: true,
  };
}

function easeToward<K extends string>(
  next: Record<K, number>,
  old: Record<K, number>,
  weight: number,
  keys: readonly K[],
) {
  for (const k of keys) next[k] += (old[k] - next[k]) * weight;
}

/** A camera and a coincident listener share geometry, timing and the current cut.
 * A separate listener has independent crossing history. */
export function regionalEnvironment(
  local: (point: { x: number; y: number; z: number }) => [number, number, number],
  spatial: RegionalSpatial,
  scene: RegionalScene,
  light: EnvironmentLight,
) {
  const reach = Math.max(0, ...scene.soundscape.rules.map((r) => r.nearWaterMeters ?? 0));
  type Sample = ReturnType<typeof readEnvironment>;
  let publication = 0;
  function observer(camera: boolean) {
    let previous: Sample | undefined;
    let seen = 0;
    let last = -Infinity;
    return (point: SpatialPoint, now: number, still = false) => {
      const old = previous;
      const distance = old ? Math.hypot(...point.map((v, i) => v - old.point[i]!)) : Infinity;
      const reset =
        still ||
        seen !== publication ||
        distance > 8 ||
        old?.revision !== spatial.revision ||
        now < last;
      if (!reset && old?.epoch === spatial.epoch && distance === 0 && now - last < 0.1) return old;
      // A cut keeps no earlier reading.
      const held = still || distance > 8 || now < last ? undefined : old;
      const next = readEnvironment(spatial, scene, point, camera, reach, light, held);
      next.reset = reset;
      if (next.confidence < 1) next.send = 0;
      if (!reset && old) {
        const w = Math.exp(-(now - last) / 0.12);
        easeToward(next, old, w, ['openness', 'rt60', 'damping', 'send', 'sky', 'block']);
        easeToward(next.lit, old.lit, w, ['sky', 'block']);
        next.size = next.size.map((v, i) => v + (old.size[i]! - v) * w);
        next.reflections = next.reflections.map((v, i) => v + (old.reflections[i]! - v) * w);
      }
      seen = publication;
      last = now;
      return (previous = next);
    };
  }
  const view = observer(true),
    ear = observer(false);
  let current: Sample | undefined;
  return {
    spatial,
    local,
    invalidate() {
      publication++;
      current = undefined;
    },
    view(point: SpatialPoint, now: number, still: boolean) {
      return (current = view(point, now, still));
    },
    listen(point: SpatialPoint, now: number) {
      if (
        current &&
        current.revision === spatial.revision &&
        current.epoch === spatial.epoch &&
        point.every((v, i) => v === current!.point[i])
      )
        return current;
      return ear(point, now);
    },
  };
}
export type RegionalEnvironment = ReturnType<typeof regionalEnvironment>;
