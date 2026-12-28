import type { DeltaDocument, DeltaInteraction } from '../../../adapters/v185';
import * as THREE from 'three';
import type { InstanceId } from '../../../adapters/v185';
import type {
  Interactable,
  InteractionView,
  InteractionState,
  InteractionStep,
  InteractionFocus,
  InteractionResult,
  InteractionCommand,
} from '../../spec/gameplay/interact';
import type { AshfoxRegionalWorldHandle } from '../../../adapters/v185';

type InteractionWorld = {
  spatial: Pick<AshfoxRegionalWorldHandle['spatial'], 'query' | 'revision'>;
};
const interactionKey = (handle: InstanceId) => JSON.stringify([handle.id, handle.generation]);
type InteractionSlot = { item: Interactable; state: InteractionState };

function interactionScore(world: InteractionWorld, view: InteractionView, item: Interactable) {
  const v = new THREE.Vector3(...item.point).sub(new THREE.Vector3(...view.eye));
  const distance = v.length(),
    forward = new THREE.Vector3(...view.forward);
  if (!(distance > 0 && distance <= view.reach && forward.lengthSq() > 0)) return;
  const facing = v.normalize().dot(forward.normalize());
  if (!(facing >= view.minCosine)) return;
  const ray = world.spatial.query({
    origin: view.eye,
    probe: { kind: 'point' },
    path: { kind: 'cast', direction: v.toArray(), travel: distance },
    exclude: view.actor.id,
    limit: 16,
    layers: ['terrain', 'bridge', 'model', 'structure', 'door'],
  });
  const first = ray.hits[0];
  const own = first?.entity === item.target.id;
  if (ray.status !== 'miss' && !(ray.status === 'hit' && own)) return;
  return Math.round((4 * facing - distance / view.reach) * 10000);
}

export class Interactions {
  private slots = new Map<string, InteractionSlot>();
  private focus = new Map<string, InteractionFocus>();
  private sequences = new Map<string, number>();
  private tick = 0;
  private stepping = false;
  settled(actors: Iterable<InstanceId>) {
    if (this.stepping) return;
    const interactions: DeltaInteraction[] = [],
      sequences: DeltaDocument['sequences'] = [];
    for (const { item, state } of this.slots.values()) {
      const { revision, active, blocked, value } = state;
      if (revision) interactions.push({ id: item.target.id, revision, active, blocked, value });
    }
    for (const actor of actors) {
      const sequence = this.sequences.get(interactionKey(actor));
      if (sequence) sequences.push({ id: actor.id, sequence });
    }
    return { interactions, sequences };
  }
  hydrate(
    world: InteractionWorld,
    targets: readonly Interactable[],
    actors: ReadonlyMap<string, InstanceId>,
    doc: DeltaDocument,
  ) {
    if (this.tick || this.slots.size) return false;
    const byId = new Map(targets.map((t) => [t.target.id, t]));
    for (const row of doc.interactions) {
      const item = byId.get(row.id);
      if (!item) return false;
    }
    this.sync(targets);
    for (const row of doc.interactions) {
      const item = byId.get(row.id)!,
        slot = this.slots.get(interactionKey(item.target));
      if (!slot) return false;
      slot.state = {
        ...slot.state,
        revision: row.revision,
        active: row.active,
        blocked: row.blocked,
        value: row.value,
        traversable: !!item.passage && world.spatial.query(item.passage).status === 'miss',
      };
    }
    for (const { id, sequence } of doc.sequences) {
      const actor = actors.get(id);
      if (!actor) return false;
      this.sequences.set(interactionKey(actor), sequence);
    }
    this.tick = doc.tick;
    return true;
  }
  state(target: InstanceId) {
    return this.slots.get(interactionKey(target))?.state;
  }

  private sync(targets: readonly Interactable[]) {
    const live = new Map<string, InteractionSlot>();
    for (const item of targets) {
      const key = interactionKey(item.target),
        old = this.slots.get(key)?.state;
      const state = old ?? {
        revision: 0,
        active: false,
        blocked: false,
        value: 0,
        traversable: false,
      };
      live.set(key, { item, state });
    }
    this.slots = live;
  }

  private discover(world: InteractionWorld, views: readonly InteractionView[]) {
    const events: InteractionFocus[] = [],
      next = new Map<string, InteractionFocus>();
    for (const view of views) {
      const key = interactionKey(view.actor),
        old = this.focus.get(key);
      let best = -Infinity,
        chosen: InteractionFocus | undefined;
      for (const { item, state } of this.slots.values()) {
        if (item.exclusive && state.active) continue;
        const score = interactionScore(world, view, item);
        if (score === undefined) continue;
        const stay = old && interactionKey(old.target) === interactionKey(item.target);
        const rank = score + (stay ? 300 : 0);
        if (rank <= best) continue;
        best = rank;
        chosen = {
          actor: view.actor,
          target: item.target,
          prompt: item.prompt,
          phase: stay ? 'stay' : 'enter',
        };
      }
      if (chosen) next.set(key, chosen);
    }
    for (const [key, old] of this.focus)
      if (next.get(key)?.phase !== 'stay') events.push({ ...old, phase: 'exit' });
    this.focus = next;
    return events.concat([...next.values()]);
  }

  private resolve(
    command: InteractionCommand,
    permit: InteractionStep['permit'],
  ): InteractionResult {
    const key = interactionKey(command.actor),
      slot = this.slots.get(interactionKey(command.target));
    const result = (status: InteractionResult['status']) => ({ command, status });
    if (
      !Number.isSafeInteger(command.sequence) ||
      command.sequence <= (this.sequences.get(key) ?? 0)
    )
      return result('stale');
    this.sequences.set(key, command.sequence);
    if (!slot || slot.state.revision !== command.expectedRevision) return result('stale');
    const focus = this.focus.get(key);
    if (!focus || interactionKey(focus.target) !== interactionKey(command.target))
      return result('denied');
    const { item, state } = slot;
    const use = command.action === 'use';
    if (use && (item.occupied || (item.exclusive && state.active))) return result('busy');
    if (!permit(command)) return result('denied');
    if (use)
      slot.state = {
        ...state,
        revision: state.revision + 1,
        active: state.blocked ? state.active : !state.active,
        blocked: false,
      };
    return result('accepted');
  }

  private passages(world: InteractionWorld) {
    for (const slot of this.slots.values()) {
      const {
        state,
        item: { passage },
      } = slot;
      const traversable = !!passage && world.spatial.query(passage).status === 'miss';
      if (state.traversable !== traversable)
        slot.state = { ...state, traversable, revision: state.revision + 1 };
    }
  }

  step(world: InteractionWorld, input: InteractionStep) {
    if (this.stepping || !Number.isSafeInteger(input.tick) || input.tick <= this.tick) return;
    this.stepping = true;
    this.tick = input.tick;
    try {
      this.sync(input.targets);
      const focus = this.discover(world, input.views);
      const decisions = input.commands.map((command) => this.resolve(command, input.permit));
      this.passages(world);
      const results = decisions.map(({ command, status }): InteractionResult => {
        const state = this.state(command.target);
        return { command, status: state ? status : 'stale', state };
      });
      return { tick: this.tick, focus, results };
    } finally {
      this.stepping = false;
    }
  }
}
