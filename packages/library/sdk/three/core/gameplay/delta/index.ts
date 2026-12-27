import type {
  DeltaBase,
  DeltaCell,
  DeltaDocument,
  DeltaEntity,
  DeltaWindow,
} from '../../../../spec/gameplay/delta';
import type { InstanceId } from '../../../../spec/gameplay/entities';
import type { Interactions } from '../interact';
import type { Mounts } from '../mount';
import type { Combat } from '../combat';
import type { BlockCommand, BlockEdit } from '../../../../spec/gameplay/edits';
import type { RegionalRevision } from '../../../../spec/regionalIndex';
import { deltaRequire, encodeDelta, decodeDelta, sameDeltaEntity, copyDelta } from './codec';

function deltaCompare(a: string, b: string) {
  for (let i = 0; i < a.length && i < b.length;) {
    const x = a.codePointAt(i)!,
      y = b.codePointAt(i)!;
    if (x !== y) return x - y;
    i += x > 65535 ? 2 : 1;
  }
  return a.length - b.length;
}
const deltaById = (a: { id: string }, b: { id: string }) => deltaCompare(a.id, b.id);
const deltaCells = (a: DeltaCell, b: DeltaCell) =>
  a.cell[0] - b.cell[0] || a.cell[1] - b.cell[1] || a.cell[2] - b.cell[2];
const deltaWindows = (a: DeltaWindow, b: DeltaWindow) =>
  deltaById(a, b) || deltaCompare(a.event, b.event) || a.cycle - b.cycle || a.start - b.start;
function deltaOrder<T>(rows: T[], compare: (a: T, b: T) => number, sort: boolean) {
  if (sort) rows.sort(compare);
  for (let i = 1; i < rows.length; i++) deltaRequire(compare(rows[i - 1]!, rows[i]!) < 0);
}
function deltaCanonical(doc: DeltaDocument, sort: boolean) {
  deltaOrder(doc.cells, deltaCells, sort);
  deltaOrder(doc.removed, deltaCompare, sort);
  deltaOrder(doc.entities, deltaById, sort);
  deltaOrder(doc.interactions, deltaById, sort);
  deltaOrder(doc.sequences, deltaById, sort);
  deltaOrder(doc.windows, deltaWindows, sort);
  for (const w of doc.windows) {
    deltaOrder(w.targets, deltaCompare, sort);
    deltaOrder(w.features, deltaCompare, sort);
  }
}
function deltaFrameValid({
  frame: {
    basis: [x, y, z],
  },
}: DeltaEntity) {
  const d =
    x[0] * (y[1] * z[2] - y[2] * z[1]) -
    y[0] * (x[1] * z[2] - x[2] * z[1]) +
    z[0] * (x[1] * y[2] - x[2] * y[1]);
  return Number.isFinite(Math.fround(d)) && Math.fround(d) !== 0;
}
function deltaResolve(actors: Map<string, DeltaEntity>, base: DeltaBase) {
  const ordered: DeltaEntity[] = [],
    done = new Set<string>(),
    ports = new Set<string>();
  for (const row of [...actors.values()].sort(deltaById)) {
    const chain: DeltaEntity[] = [];
    let node: DeltaEntity | undefined = row;
    while (node && !done.has(node.id)) {
      done.add(node.id);
      chain.push(node);
      const link: DeltaEntity['link'] = node.link;
      const parent: DeltaEntity | undefined = link ? actors.get(link.parent) : undefined;
      if (link) {
        const key = JSON.stringify([link.parent, link.socket]);
        deltaRequire(parent && !ports.has(key));
        ports.add(key);
        if (link.role === 'equipment') deltaRequire(link.velocity.every((x) => x === 0));
      }
      deltaRequire(deltaFrameValid(node) && base.entity(node, parent));
      node = parent;
    }
    if (node) deltaRequire(!chain.includes(node));
    while (chain.length) ordered.push(chain.pop()!);
  }
  return ordered;
}
function deltaCheck(doc: DeltaDocument, base: DeltaBase) {
  deltaRequire(
    doc.world === base.world &&
      doc.baseDigest === base.baseDigest &&
      doc.revision === base.revision,
    'stale',
  );
  deltaRequire(
    /^[0-9a-f]{64}$/.test(doc.baseDigest) &&
      doc.period > 0 &&
      Number.isFinite(doc.period * doc.tick),
  );
  deltaRequire(doc.revision > 0 || !doc.cells.length);
  for (const c of doc.cells) deltaRequire(c.before !== c.after && base.cell(c));
  const actors = new Map(base.entities);
  for (const id of doc.removed) deltaRequire(actors.delete(id));
  for (const e of doc.entities) {
    const a = e.action;
    deltaRequire(!a || (a.time >= 0 && (a.loop || a.cycle === 0)));
    deltaRequire(!base.entities.has(e.id) || actors.has(e.id));
    actors.set(e.id, e);
  }
  for (const i of doc.interactions) deltaRequire(i.revision > 0 && base.interaction(i));
  for (const s of doc.sequences) deltaRequire(s.sequence > 0 && actors.has(s.id));
  for (const w of doc.windows) {
    const owner = actors.get(w.id),
      p = w.projectile;
    deltaRequire(
      owner && w.start >= 0 && w.start <= doc.tick * doc.period && base.window(w, owner),
    );
    deltaRequire(w.targets.every((t) => actors.has(t)));
    deltaRequire(!!p === (w.kind === 'projectile_release'));
    if (p)
      deltaRequire(
        p.radius >= 0 &&
          p.lifetime > 0 &&
          Number.isFinite(w.start + p.lifetime) &&
          w.start + p.lifetime > doc.tick * doc.period,
      );
    else deltaRequire(owner.action?.cycle === w.cycle);
  }
  return deltaResolve(actors, base);
}

/** Fold only a successful regional receipt, cancelling undo pairs against the immutable base. */
export class DeltaBlocks {
  private readonly patch = new Map<string, DeltaCell>();
  private pending = false;
  private cut: number;
  constructor(
    private runtime: RegionalRevision,
    saved?: DeltaDocument,
  ) {
    if (saved)
      deltaRequire(
        saved.world === runtime.world && saved.baseDigest === runtime.baseDigest,
        'stale',
      );
    this.cut = saved?.revision ?? runtime.revision;
    for (const c of saved?.cells ?? []) this.patch.set(c.cell.join(), c);
  }
  get revision() {
    return { ...this.runtime, revision: this.cut };
  }
  get busy() {
    return this.pending;
  }
  /** Call before staging and release with committed or cancelled at the fixed boundary. */
  begin() {
    deltaRequire(!this.pending, 'busy');
    this.pending = true;
  }
  cancelled() {
    this.pending = false;
  }
  committed(command: BlockCommand, next: RegionalRevision) {
    const r = this.runtime;
    deltaRequire(Number.isSafeInteger(this.cut + 1), 'stale');
    for (const t of [command.expected, next])
      deltaRequire(
        t.world === r.world && t.generation === r.generation && t.baseDigest === r.baseDigest,
        'stale',
      );
    deltaRequire(
      command.expected.revision === r.revision && next.revision === r.revision + 1,
      'stale',
    );
    const changes = new Map<string, DeltaCell>();
    for (const { cell, action, material } of command.changes) {
      const key = cell.join(),
        old = this.patch.get(key),
        from = action === 'break' ? material : undefined;
      deltaRequire(!changes.has(key) && (!old || old.after === from));
      changes.set(key, {
        cell,
        before: old ? old.before : from,
        after: action === 'place' ? material : undefined,
      });
    }
    for (const [k, c] of changes)
      if (c.before === c.after) this.patch.delete(k);
      else this.patch.set(k, c);
    this.runtime = next;
    this.cut++;
    this.pending = false;
  }
  cells() {
    return Array.from(this.patch.values());
  }
}

/** Build a sparse cut from the fixed owners and the host's settled identity list. */
export function captureDelta(
  base: DeltaBase,
  blocks: DeltaBlocks,
  step: {
    tick: number;
    period: number;
    actors: ReadonlyMap<string, InstanceId>;
    entities: DeltaEntity[] | undefined;
    mounts: Mounts;
    interactions: Interactions;
    combat: Combat;
  },
): DeltaDocument | undefined {
  const { tick, period, actors, entities } = step;
  if (blocks.busy || !entities || actors.size !== entities.length) return;
  const links = step.mounts.settled();
  const uses = step.interactions.settled(actors.values());
  const windows = step.combat.settled(tick * period, actors.values());
  if (!links || !uses || !windows) return;
  const removed = Array.from(base.entities.keys()).filter((id) => !actors.has(id));
  const changed: DeltaEntity[] = [];
  for (const e of entities) {
    if (!actors.has(e.id)) return;
    const link = links.get(e.id);
    if (link && e.link) return;
    links.delete(e.id);
    const row = link ? { ...e, link } : e;
    const initial = base.entities.get(e.id);
    if (!initial || !sameDeltaEntity(initial, row)) changed.push(row);
  }
  if (links.size) return;
  const { world, baseDigest, revision } = blocks.revision;
  return {
    world,
    baseDigest,
    revision,
    tick,
    period: Math.round(period * 1e9) / 1e9,
    cells: blocks.cells(),
    removed,
    entities: changed,
    ...uses,
    windows,
  };
}

/** A private fresh base. Publish batches through prepareBlocks, then create all
 * identities before linking. Discard the whole candidate on any failure. */
export interface DeltaCandidate<T> {
  value: T;
  publish(changes: BlockEdit[]): Promise<void>;
  spawn(entity: DeltaEntity): Promise<void>;
  attach(entity: DeltaEntity): void | Promise<void>;
  finish(document: DeltaDocument): Promise<void>;
  discard(): void;
}
export class DeltaSession<T> {
  private restoring = false;
  constructor(
    private live: T,
    private readonly read: (value: T) => DeltaDocument | undefined,
  ) {}
  get current() {
    return this.live;
  }
  snapshot(base: DeltaBase) {
    deltaRequire(!this.restoring, 'busy');
    const cut = this.read(this.live);
    deltaRequire(cut, 'busy');
    const doc = copyDelta(cut);
    deltaCanonical(doc, true);
    deltaCheck(doc, base);
    return doc;
  }
  static serialize(document: DeltaDocument) {
    const doc = copyDelta(document);
    deltaCanonical(doc, true);
    return encodeDelta(doc);
  }
  static validate(bytes: Uint8Array, base: DeltaBase) {
    const doc = decodeDelta(bytes);
    deltaCanonical(doc, false);
    deltaCheck(doc, base);
    return doc;
  }
  async restore(bytes: Uint8Array, base: DeltaBase, open: () => Promise<DeltaCandidate<T>>) {
    deltaRequire(!this.restoring, 'busy');
    const doc = decodeDelta(bytes);
    deltaCanonical(doc, false);
    const actors = deltaCheck(doc, base);
    const before = this.read(this.live);
    deltaRequire(before, 'busy');
    deltaRequire(before.world === doc.world && before.baseDigest === doc.baseDigest, 'stale');
    const guard = DeltaSession.serialize(before);
    this.restoring = true;
    let candidate: DeltaCandidate<T> | undefined;
    try {
      candidate = await open();
      deltaRequire(candidate.value !== this.live);
      for (const action of ['break', 'place'] as const) {
        const batch: BlockEdit[] = [];
        for (const c of doc.cells) {
          const material = action === 'break' ? c.before : c.after;
          if (material) batch.push({ action, cell: c.cell, material });
        }
        if (batch.length) await candidate.publish(batch);
      }
      for (const e of actors) await candidate.spawn(e);
      for (const e of actors) if (e.link) await candidate.attach(e);
      await candidate.finish(doc);
      const built = this.read(candidate.value);
      deltaRequire(built, 'busy');
      deltaRequire(
        built.world === doc.world &&
          built.baseDigest === doc.baseDigest &&
          built.revision === doc.revision &&
          built.tick === doc.tick &&
          built.period === doc.period,
        'stale',
      );
      const current = this.read(this.live);
      deltaRequire(current, 'busy');
      const after = DeltaSession.serialize(current);
      deltaRequire(after.length === guard.length && guard.every((b, i) => b === after[i]), 'stale');
      const old = this.live;
      this.live = candidate.value;
      return old;
    } catch (error) {
      if (candidate && candidate.value !== this.live) candidate.discard();
      throw error;
    } finally {
      this.restoring = false;
    }
  }
}
