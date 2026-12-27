import type { BlockHost, BlockHostState } from '../../../../../exports/blockHost';
import type { BlockCommand } from '../../../../../../../library/sdk/spec/gameplay/edits';
import {
  RegionalEdits,
  type RegionalRevision,
} from '../../../../../../../library/sdk/spec/regionalIndex';
import type { CompiledObject } from '../../../../../compiler/directory/regionalWorld';
import {
  compileBlockEdits,
  type BlockReduction,
  type BlockStateSnapshot,
  type BlockTileSource,
} from './blockTiles';
import { placementRecord } from './pack';
import type { Placement } from './types';
import { writeRegional, type RegionalWrite } from './write';

type ObjectOf = (id: string) => CompiledObject;
type Receipt = Parameters<BlockHost['confirm']>[0];
type Decision = Parameters<BlockHost['discard']>[1];

function sameTicket(a: RegionalRevision, b: RegionalRevision) {
  return (
    a.world === b.world &&
    a.baseDigest === b.baseDigest &&
    a.revision === b.revision &&
    a.generation === b.generation
  );
}

function sameCommand(a: BlockCommand, b: BlockCommand) {
  return (
    a.commandId === b.commandId &&
    sameTicket(a.expected, b.expected) &&
    Array.isArray(b.changes) &&
    a.changes.length === b.changes.length &&
    a.changes.every(({ cell, action, material }, i) => {
      const other = b.changes[i]!;
      return (
        action === other.action &&
        material === other.material &&
        Array.isArray(other.cell) &&
        cell.length === other.cell.length &&
        cell.every((n, j) => n === other.cell[j])
      );
    })
  );
}

interface Live {
  source: BlockTileSource;
  structures: Placement[];
  objectOf: ObjectOf;
  records: RegionalWrite['surfaces']['records'];
  tiles: RegionalEdits;
  committed: BlockStateSnapshot;
  ids: Set<string>;
  bytes: number;
}

function locator({ source, structures, committed, objectOf, records }: Live) {
  const occupied = new Set(Array.from(committed.instances.values(), (p) => p.slot));
  const slots = new Map<string, number>();
  let next = source.header.archetypes.length;
  return ({ cell: [x, y, z] }: BlockCommand['changes'][number]) => {
    const match = structures.filter((p) => {
      if (x < p.minX || x > p.maxX || z < p.minZ || z > p.maxZ) return false;
      const solid = source.context.solids.get(p.packId)!;
      const layer = y - Math.floor(p.y / 2) - solid.originY;
      return layer >= 0 && layer < solid.size[1];
    });
    if (match.length > 1) throw new Error('Ambiguous placement');
    const p = match[0];
    if (!p) return;
    const object = objectOf(p.packId);
    if (object.kind !== 'structure') throw new Error('Missing structure');
    if (!slots.has(p.id)) {
      while (occupied.has(next)) next++;
      slots.set(p.id, next++);
    }
    const placement = placementRecord(p, (id) =>
      source.header.archetypes.findIndex((a) => a.id === id),
    );
    return { placement, source: object, records, slot: slots.get(p.id)! };
  };
}

async function stage(live: Live, command: BlockCommand) {
  const { tiles, source, committed } = live;
  if (
    typeof command.commandId !== 'string' ||
    !command.commandId.trim() ||
    live.ids.has(command.commandId)
  )
    throw new Error('Invalid or repeated command identity');
  if (
    !sameTicket(tiles.revision, command.expected) ||
    !Array.isArray(command.changes) ||
    !command.changes.length
  )
    throw new Error('Stale or empty command');
  const { state, product } = await compileBlockEdits(
    source,
    tiles,
    committed,
    command,
    locator(live),
  );
  const { ticket, columns, records, completed, placements } = product;
  let remaining = live.bytes;
  for (const { files } of placements) for (const file of files) remaining -= file.byteLength;
  for (const { bytes } of completed) remaining -= bytes.byteLength;
  if (remaining < 0) throw new Error('Block product exceeds byte budget');
  const publish = await tiles.prepare(ticket, columns, records, completed);
  const commit = () => {
    publish();
    live.committed = state;
  };
  return { product, pending: { command, revision: { ...ticket }, commit } };
}

class RegionalBlockHost implements BlockHost {
  #live?: Live;
  #pending?: Awaited<ReturnType<typeof stage>>['pending'];
  #busy = false;
  #uncertain = false;

  constructor(live: Live) {
    this.#live = live;
  }

  get state(): BlockHostState {
    if (!this.#live) throw new Error('Closed block host');
    const status = this.#uncertain
      ? 'uncertain'
      : this.#pending
        ? 'prepared'
        : this.#busy
          ? 'preparing'
          : 'committed';
    return {
      status,
      revision: this.#live.tiles.revision,
      pending: structuredClone(this.#pending?.command),
    };
  }

  async prepare(input: BlockCommand, signal?: AbortSignal) {
    if (!this.#live || this.#pending || this.#busy) throw new Error('Block host unavailable');
    this.#busy = true;
    try {
      signal?.throwIfAborted();
      const { product, pending } = await stage(this.#live, structuredClone(input));
      signal?.throwIfAborted();
      if (!this.#live) throw new Error('Closed block host');
      // A delayed receipt from a rejected attempt must never match a new one.
      this.#live.ids.add(pending.command.commandId);
      this.#pending = pending;
      return product;
    } finally {
      this.#busy = false;
    }
  }

  #resolve(receipt: Receipt, unchanged: boolean) {
    if ('failure' in receipt) throw new Error('Expected a successful publication');
    const { command, revision } = receipt;
    const pending = this.#pending;
    if (!pending || !sameCommand(pending.command, command))
      throw new Error('Unknown block command');
    if (sameTicket(pending.revision, revision)) pending.commit();
    else if (!unchanged || !sameTicket(command.expected, revision))
      throw new Error('Unexpected player revision');
    this.#pending = undefined;
    this.#uncertain = false;
    return this.state;
  }

  confirm(receipt: Receipt) {
    if (this.#uncertain) throw new Error('Resynchronise the player first');
    return this.#resolve(receipt, false);
  }

  discard(command: BlockCommand, reason: Decision) {
    if (this.#uncertain || !this.#pending || !sameCommand(this.#pending.command, command))
      throw new Error('No matching prepared command');
    if (reason === 'uncertain') this.#uncertain = true;
    else if (reason === 'rejected' || reason === 'cancelled') this.#pending = undefined;
    else throw new Error('Unknown player outcome');
    return this.state;
  }

  resynchronise(verified: Receipt) {
    if (!this.#uncertain) throw new Error('No uncertain publication');
    return this.#resolve(verified, true);
  }

  close() {
    this.#live = undefined;
    this.#pending = undefined;
  }
}

/** Observe the ordinary generation once. The consumer may publish it or drain
 * it without writing files. A partial build can never become a live host. */
export function buildBlockHost(write: RegionalWrite, objectOf: ObjectOf) {
  let source: BlockTileSource | undefined;
  const children = new Map<string, BlockReduction>();
  const structures = new Map<string, Placement>();
  const index: string[] = [];
  const decoder = new TextDecoder();
  let complete = false;
  const edits = {
    begin(value: BlockTileSource) {
      source = value;
    },
    retain(key: string, child: BlockReduction) {
      children.set(key, child);
      for (const p of child.placements) if (p.kind === 'structure') structures.set(p.id, p);
    },
  };
  async function* outputs() {
    for await (const output of writeRegional({ ...write, edits })) {
      if (output.kind === 'index') index.push(decoder.decode(output.bytes));
      yield output;
    }
    complete = true;
  }
  async function open(world: string, generation: number, bytes: number) {
    if (!source || !complete) throw new Error('No completed regional build');
    complete = false;
    const tiles = await RegionalEdits.open(world, generation, index.join(''), children.size, bytes);
    index.length = 0;
    const committed = { ground: new Map(), instances: new Map(), children };
    return new RegionalBlockHost({
      source,
      structures: [...structures.values()],
      objectOf,
      records: write.surfaces.records,
      tiles,
      committed,
      ids: new Set(),
      bytes,
    });
  }
  return { outputs: outputs(), open };
}
