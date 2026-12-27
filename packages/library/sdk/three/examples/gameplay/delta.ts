import {
  deltaRequire,
  copyDelta,
  decodeDelta,
  sameDeltaEntity,
  serializeDelta,
  deltaCanonical,
  deltaCheck,
  type BlockEdit,
  type InstanceId,
  type DeltaBlocks,
  type DeltaBase,
  type DeltaDocument,
  type DeltaEntity,
} from '../../adapters/v185';
import type { Interactions } from './interact';
import type { Mounts } from './mount';
import type { CapsuleMotor } from './control';
import type { Combat } from './combat';
/** Build a sparse cut from the fixed owners and the host's settled identity list. */
export function captureDelta(
  base: DeltaBase,
  blocks: DeltaBlocks,
  step: {
    tick: number;
    period: number;
    actors: ReadonlyMap<string, InstanceId>;
    entities: DeltaEntity[] | undefined;
    motors?: ReadonlyMap<string, CapsuleMotor>;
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
    const motor = step.motors?.get(e.id);
    if (motor?.jump || motor?.impulse || motor?.support) return;
    if (motor?.motion)
      e.motion = { velocity: [...motor.motion.velocity], yaw: motor.motion.yawRadians };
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
  async restore(bytes: Uint8Array, base: DeltaBase, open: () => Promise<DeltaCandidate<T>>) {
    deltaRequire(!this.restoring, 'busy');
    const doc = decodeDelta(bytes);
    deltaCanonical(doc, false);
    const actors = deltaCheck(doc, base);
    const before = this.read(this.live);
    deltaRequire(before, 'busy');
    deltaRequire(before.world === doc.world && before.baseDigest === doc.baseDigest, 'stale');
    const guard = serializeDelta(before);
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
      const after = serializeDelta(current);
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
