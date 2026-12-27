import type {
  BlockAuthority,
  BlockCommand,
  BlockProduct,
  BlockResult,
} from '../../../spec/gameplay/edits';
import { BlockTransaction } from '../gameplay/edits';
import { BlockCatalog } from '../gameplay/edits/catalog';
import type { AshfoxRegionalWorldHandle, StructurePose } from '../regionalTypes';
import * as THREE from 'three';
import { composeSpatialFrame, type SpatialInstance } from '../../../spec/spatial';
import {
  effectiveOpening,
  type RegionalArchetype,
  type RegionalLeaf,
  type Box16,
  regionalChunkKey,
  regionalTileKey,
  type RegionalDirty,
  type RegionalEdits,
  type RegionalPlacement,
} from '../../../spec/regionalIndex';
import { readSpatial, spatialLeaf, type SpatialBody } from '../../../spec/spatial';
import { regionalPlacements, type RegionalSource } from '../regionalSource';
import { SpatialWorld, type SpatialBudget } from './world';

export async function regionalBody(source: RegionalSource, index: number, signal: AbortSignal) {
  const file = source.index.header.archetypes[index]?.files.find((f) => f.role === 'spatial.json');
  if (!file) throw new Error('Missing spatial archetype');
  return source.residency.acquire('spatial/' + file.sha256, file.bytes * 4, signal, async (scope) =>
    readSpatial(await source.file(file, scope)),
  );
}

let epoch = 0;

function bindLeaf(leaf: RegionalLeaf, body: SpatialBody, meters: number) {
  const boxes: Box16[] = [];
  for (const [layer, , x, y, z, u, v, w, key] of body.boxes)
    if (layer === 'door' && key === leaf.id) boxes.push([x, y, z, u, v, w]);
  const rest = body.frames[leaf.id]!;
  const bounds = new THREE.Box3();
  for (const solid of body.solids) {
    if (solid.bone !== leaf.id) continue;
    for (const p of solid.shape === 'box' ? [solid.min, solid.max] : solid.vertices)
      bounds.expandByPoint(new THREE.Vector3(...p));
  }
  if (Boolean(boxes.length) !== bounds.isEmpty()) throw new Error('Invalid leaf solids');
  // Model coordinates are metres. Grid geometry is in blocks.
  const unit = boxes.length ? meters : 1;
  for (const box of boxes) {
    bounds.expandByPoint(new THREE.Vector3().fromArray(box).divideScalar(16));
    bounds.expandByPoint(new THREE.Vector3().fromArray(box, 3).divideScalar(16));
  }
  const pivot = new THREE.Vector3(...rest.pos).divideScalar(unit);
  const [x, y, z] = rest.basis;
  const bind = new THREE.Matrix4()
    .makeBasis(new THREE.Vector3(...x), new THREE.Vector3(...y), new THREE.Vector3(...z))
    .setPosition(pivot);
  return {
    leaf,
    boxes,
    rest,
    pivot,
    unit,
    bounds: bounds.applyMatrix4(bind),
    axis: new THREE.Vector3(...leaf.axis).transformDirection(bind),
  };
}
function sampleLeaf(binding: ReturnType<typeof bindLeaf>, value: number) {
  const { leaf, boxes, pivot, axis, unit, rest } = binding;
  const delta = value - leaf.rest;
  const shift =
    leaf.motion === 'slide' ? axis.clone().multiplyScalar(delta / 16) : new THREE.Vector3();
  const turn = new THREE.Matrix4().makeRotationAxis(
    axis,
    leaf.motion === 'hinge' ? THREE.MathUtils.degToRad(delta) : 0,
  );
  const column = (i: number) => new THREE.Vector3().setFromMatrixColumn(turn, i).toArray();
  const basis = [column(0), column(1), column(2)] as const;
  const matrix = turn.setPosition(pivot.clone().add(shift).sub(pivot.clone().applyMatrix4(turn)));
  const frame = composeSpatialFrame(
    {
      pos: new THREE.Vector3().setFromMatrixPosition(matrix).multiplyScalar(unit).toArray(),
      basis,
    },
    rest,
  );
  const origin = new THREE.Vector3(...leaf.pivot).addScaledVector(shift, 16).toArray();
  const bounds = binding.bounds.clone().applyMatrix4(matrix);
  return { value, binding, origin, basis, boxes, frame, matrix, bounds };
}

export class PlacementLeaves {
  readonly poses = new Map<string, ReturnType<typeof sampleLeaf>>();
  readonly world = new Map<string, SpatialInstance['root']>();
  interior: RegionalArchetype['interior'];
  constructor(
    readonly design: RegionalArchetype,
    body: SpatialBody,
    meters: number,
  ) {
    for (const leaf of design.leaves!)
      this.poses.set(leaf.id, sampleLeaf(bindLeaf(leaf, body, meters), leaf.rest));
    this.interior = this.openings();
  }
  private openings(changed?: string): RegionalArchetype['interior'] {
    const base = this.design.interior;
    if (!base) return;
    const rooms = base.rooms.map((room, i) => {
      const last = this.interior?.rooms[i] ?? room;
      if (changed && !room.openings.some((o) => o.leafIds?.includes(changed))) return last;
      return {
        ...room,
        openings: room.openings.map((o, j) =>
          !changed || o.leafIds?.includes(changed)
            ? effectiveOpening(o, this.poses)
            : last.openings[j]!,
        ),
      };
    });
    return { ...base, rooms };
  }
  move(leaf: RegionalLeaf, value: number, root: SpatialInstance['root']) {
    const pose = sampleLeaf(this.poses.get(leaf.id)!.binding, value);
    this.poses.set(leaf.id, pose);
    this.world.set(leaf.id, composeSpatialFrame(root, pose.frame));
    this.interior = this.openings(leaf.id);
    return pose;
  }
}

type RegionalLeafState = { state: PlacementLeaves; revision: number };

/** Request logical cells explicitly, including both owners of a seam. They survive
 * changes of camera, render LOD and visibility. Evict only after simulation leaves.
 * Await load(x,z) before querying. Failed reads reject and leave the cell unknown. */
export class RegionalSpatial extends SpatialWorld {
  private readonly saved = new Map<string, RegionalLeafState>();
  private readonly cells = new Map<string, string[]>();
  private readonly structures = new Map<
    string,
    {
      state: PlacementLeaves;
      archetype: number;
      root: SpatialInstance['root'];
      cells: Map<string, readonly [number, number]>;
    }
  >();
  private readonly pending = new Map<string, AbortController>();
  private readonly pins = new Map<string, AbortController>();
  private edits?: RegionalEdits;
  private catalog: BlockCatalog;
  private closed = false;
  constructor(
    private readonly source: RegionalSource,
    world: string,
    budget?: SpatialBudget,
    private readonly onPose?: (key: number, id: string, state: PlacementLeaves) => void,
    private readonly stageView?: (
      source: RegionalSource,
      records: BlockProduct['records'],
      packs: ReadonlyMap<string, Uint8Array<ArrayBuffer>>,
      scope: AbortSignal,
    ) => Promise<{ check(): void; publish(): void }>,
  ) {
    const { blockMeters, tileBlocks } = source.index.header;
    super(
      Object.freeze({ world, generation: ++epoch, baseDigest: source.generation, revision: 0 }),
      blockMeters,
      tileBlocks,
      budget,
    );
    this.catalog = new BlockCatalog(source.index.header);
  }

  private async owners(x: number, z: number, signal: AbortSignal, source: RegionalSource) {
    const { header, tiles } = source.index;
    const { bounds, archetypes } = header;
    const placements = new Map<string, readonly RegionalPlacement[]>();
    const bodies = new Map<number, SpatialBody>();
    const owners: Promise<void>[] = [];
    const kinds = new Map<number, Promise<SpatialBody>>();
    const requireBody = (index: number) => {
      if (!kinds.has(index)) kinds.set(index, regionalBody(source, index, signal));
    };
    const read = async (i: number, j: number) => {
      const key = regionalChunkKey(this.revision.world, { level: 0, x: i, z: j });
      const tile = tiles.get(regionalTileKey(0, i, j));
      if (!tile) throw new Error('Missing spatial owner');
      const owned = await regionalPlacements(source, tile, signal);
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

  private async leaf(
    x: number,
    z: number,
    signal: AbortSignal,
    source: RegionalSource,
    states: typeof this.saved,
  ) {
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
          return readSpatial(bytes);
        },
      ),
      this.owners(x, z, signal, source),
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
    return this.prepareLeaf(x, z, source, states, data);
  }
  private prepareLeaf(
    x: number,
    z: number,
    source: RegionalSource,
    states: typeof this.saved,
    data: readonly SpatialInstance[],
  ) {
    const { header } = source.index;
    const key = regionalTileKey(0, x, z);
    const items: {
      id: string;
      root: SpatialInstance['root'];
      archetype: number;
      saved: RegionalLeafState;
    }[] = [];
    for (const item of data) {
      if (item.archetype === undefined) continue;
      const design = header.archetypes[item.archetype]!;
      if (!design.leaves?.length) continue;
      const old = this.saved.get(item.id);
      // Replacing a neighbouring tile must not advance an unchanged peer's
      // pose revision when advance() releases its last old collision leaf.
      let saved = states.get(item.id) ?? (old && source !== this.source ? { ...old } : old);
      if (saved?.state.design !== design) {
        const state = new PlacementLeaves(design, item.body, this.blockMeters);
        for (const leaf of design.leaves) {
          const value = old?.state.poses.get(leaf.id)?.value ?? leaf.rest;
          state.move(leaf, value, item.root);
        }
        saved = { state, revision: (old?.revision ?? -1) + 1 };
      }
      states.set(item.id, saved);
      Object.assign(item, { poses: saved.state.world });
      items.push({ id: item.id, root: item.root, archetype: item.archetype, saved });
    }
    const leaf = this.buildLeaf(x, z, data);
    return () => {
      this.release(key);
      this.cells.set(
        key,
        items.map((item) => item.id),
      );
      for (const { id, root, archetype, saved } of items) {
        this.saved.set(id, saved);
        let held = this.structures.get(id);
        if (!held || held.state !== saved.state) {
          held = { state: saved.state, archetype, root, cells: held?.cells ?? new Map() };
          this.structures.set(id, held);
        }
        held.cells.set(key, [x, z]);
      }
      this.installLeaf(leaf);
    };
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
      const install = await this.leaf(x, z, controller.signal, this.source, new Map());
      controller.signal.throwIfAborted();
      this.writable();
      install();
      this.pins.get(key)?.abort();
      this.pins.set(key, controller);
    } finally {
      if (this.pins.get(key) !== controller) controller.abort();
      signal?.removeEventListener('abort', cancel);
      if (this.pending.get(key) === controller) this.pending.delete(key);
    }
  }

  restored(id: string, base?: PlacementLeaves) {
    const saved = this.saved.get(id)?.state;
    return base && saved?.design !== base.design ? base : (saved ?? base);
  }
  leafRevision(id: string) {
    return this.structures.has(id) ? this.saved.get(id)?.revision : undefined;
  }
  poseLeaf({ placement, generation, expectedRevision, leaf, value }: StructurePose) {
    const held = this.structures.get(placement),
      saved = this.saved.get(placement);
    if (
      !held ||
      !saved ||
      generation !== this.revision.generation ||
      expectedRevision !== saved.revision ||
      !Number.isFinite(value) ||
      !Number.isFinite(Math.fround(value))
    )
      return;
    const spec = saved.state.design.leaves!.find((l) => l.id === leaf);
    if (!spec) return;
    this.writable();
    held.state.move(spec, value, held.root);
    this.refitDoors(placement, held.cells.values());
    this.onPose?.(held.archetype, placement, held.state);
    return ++saved.revision;
  }
  private release(key: string) {
    for (const id of this.cells.get(key) ?? []) {
      const held = this.structures.get(id)!;
      held.cells.delete(key);
      if (!held.cells.size) {
        this.structures.delete(id);
        this.saved.get(id)!.revision++;
      }
    }
    this.cells.delete(key);
  }
  override evict(x: number, z: number) {
    super.evict(x, z);
    const key = regionalTileKey(0, x, z);
    this.release(key);
    this.pending.get(key)?.abort();
    this.pins.get(key)?.abort();
    this.pins.delete(key);
  }

  private edit?: AbortController;
  async prepareBlocks(
    command: BlockCommand,
    product: BlockProduct,
    authority: BlockAuthority,
    navigation: Parameters<AshfoxRegionalWorldHandle['prepareBlocks']>[3],
    limit: number,
    signal?: AbortSignal,
  ): Promise<() => BlockResult> {
    const tx = BlockTransaction.begin(command, this.revision, this.blockMeters, authority);
    if (typeof tx === 'string') return () => ({ failure: tx });
    try {
      const columns = tx.dependencies(product);
      if (!columns) return () => ({ failure: 'stale' });
      const change = await this.prepareChange(
        [product.ticket, columns, product.records, product.completed],
        limit,
        signal,
        tx,
        product.placements,
      );
      return () => {
        const failure = tx.check(this.revision);
        if (failure) {
          change.cancel();
          return { failure };
        }
        try {
          change.commit(() => navigation.advance(this, 0, tx.bounds));
          return { command: tx.command, revision: this.revision };
        } catch {
          return { failure: change.signal.aborted ? 'cancelled' : 'unavailable' };
        } finally {
          change.cancel();
        }
      };
    } catch {
      return () => ({ failure: signal?.aborted ? 'cancelled' : 'unavailable' });
    }
  }

  private changedLeaves(dependencies: BlockProduct['records']) {
    // Each collision leaf uses the terrain at its own address and the
    // placements of all nine owners, including retained neighbour packs.
    const changed = (tile: (typeof dependencies)[number], section: string) => {
      const before = this.source.index.tiles.get(regionalTileKey(tile.level, tile.x, tile.z));
      return before?.sections[section]?.sha256 !== tile.sections[section]?.sha256;
    };
    const owners = dependencies.filter((t) => !t.level && changed(t, 'placements'));
    return dependencies.filter(
      (t) =>
        !t.level &&
        (changed(t, 'spatial') ||
          owners.some((p) => Math.abs(p.x - t.x) <= 1 && Math.abs(p.z - t.z) <= 1)),
    );
  }

  async prepareChange(
    input: Parameters<RegionalEdits['prepare']>,
    limit: number,
    signal?: AbortSignal,
    tx?: BlockTransaction,
    placements: BlockProduct['placements'] = [],
  ) {
    const { source, revision } = this;
    let bytes = 0;
    for (const c of input[3]) bytes += c.bytes.length;
    for (const p of placements) for (const f of p.files) bytes += f.length;
    if (bytes > limit || this.closed) throw new Error('Unavailable regional edit');
    const [ticket, columns, dependencies, completed] = structuredClone(input);
    const copies = structuredClone(placements);
    if (tx && this.edit && !this.edit.signal.aborted) throw new Error('Revision in flight');
    this.edit?.abort();
    const edit = (this.edit = new AbortController());
    const scope = edit.signal;
    const cancel = () => edit.abort();
    if (signal?.aborted) cancel();
    else signal?.addEventListener('abort', cancel, { once: true, signal: edit.signal });
    try {
      scope.throwIfAborted();
      const leaves = this.changedLeaves(dependencies);
      const valid = leaves.map((t) => {
        const key = regionalTileKey(0, t.x, t.z),
          pin = this.pins.get(key);
        return () => this.pins.get(key) === pin;
      });
      const edits = await source.edits(revision.world, revision.generation, limit, scope);
      const swap = await edits.prepare(ticket, columns, dependencies, completed);
      scope.throwIfAborted();
      const packs = new Map<string, Uint8Array<ArrayBuffer>>();
      for (const { key } of completed) {
        const bytes = swap.staged(key);
        if (bytes) packs.set(key, bytes);
      }
      const records = dependencies.filter((t) => packs.has(regionalChunkKey(ticket.world, t)));
      const { staged, next } = await this.catalog.stage(
        source,
        ticket,
        tx?.command.commandId ?? '',
        copies,
        records,
        packs,
        limit,
        scope,
      );
      const states = new Map<string, RegionalLeafState>();
      const installs: (() => void)[] = [];
      for (const { x, z } of leaves) {
        const key = regionalTileKey(0, x, z);
        const old = this.pins.get(key);
        if (!old) continue;
        for (const id of this.cells.get(key) ?? []) {
          const before = this.leafRevision(id);
          valid.push(() => before === this.leafRevision(id));
        }
        const pin = new AbortController();
        const drop = () => pin.abort();
        scope.throwIfAborted();
        scope.addEventListener('abort', drop, { once: true });
        const install = await this.leaf(x, z, pin.signal, staged, states);
        installs.push(() => {
          scope.removeEventListener('abort', drop);
          this.pins.set(key, pin);
          install();
        });
      }
      const view = await this.stageView?.(staged, records, packs, scope);
      scope.throwIfAborted();
      return {
        signal: scope,
        cancel,
        commit: (invalidate?: () => void) => {
          scope.throwIfAborted();
          if (this.closed || valid.some((check) => !check()) || this.revision !== revision)
            throw new Error('Stale spatial edit');
          view?.check();
          const dirty = this.commit(edits, swap);
          this.catalog = next;
          source.publishCatalog(next.files, staged.index.header);
          for (const tile of records) source.publish(tile);
          for (const install of installs) install();
          invalidate?.();
          view?.publish();
          return dirty;
        },
      };
    } catch (error) {
      cancel();
      throw error;
    }
  }

  private commit(edits: RegionalEdits, swap: () => readonly RegionalDirty[]) {
    this.writable();
    const dirty = swap();
    this.advance(edits.revision, dirty);
    this.edits = edits;
    for (const controller of this.pending.values()) controller.abort();
    return dirty;
  }

  override dispose() {
    this.edit?.abort();
    super.dispose();
    this.closed = true;
    this.cells.clear();
    this.structures.clear();
    this.saved.clear();
    for (const controller of this.pending.values()) controller.abort();
    this.pending.clear();
    for (const pin of this.pins.values()) pin.abort();
    this.pins.clear();
    this.edits = undefined;
  }
}
