import type { DeltaDocument, DeltaInteraction } from '../../../../spec/gameplay/delta';
import * as THREE from 'three';
import type { InstanceId } from '../../../../spec/gameplay/entities';
import type {
  Interactable,
  InteractionLeaf,
  InteractionTravel,
  InteractionView,
  InteractionState,
  InteractionStep,
  InteractionFocus,
  InteractionResult,
  InteractionCommand,
} from '../../../../spec/gameplay/interact';
import type { SpatialInstance } from '../../../../spec/spatial';
import type { RegionalLeaf } from '../../../../spec/regionalIndex';
import type { AshfoxRegionalWorldHandle } from '../../regionalTypes';
import { interactionBlocked } from './sweep';

/** Resolve the sweep frame from the same rest binding as the placement writer. */
export function bindInteractionLeaf(
  instance: SpatialInstance,
  spec: RegionalLeaf,
  blockMeters: number,
  travel: InteractionTravel,
): InteractionLeaf {
  const { root, body } = instance;
  const basis = new THREE.Matrix3().fromArray(root.basis.flat());
  const axis = new THREE.Vector3(...spec.axis).applyMatrix3(basis);
  if (spec.motion === 'slide') axis.multiplyScalar(blockMeters / 16);
  const pivot = new THREE.Vector3(...body.frames[spec.id]!.pos)
    .applyMatrix3(basis)
    .add(new THREE.Vector3(...root.pos));
  return {
    ...travel,
    placement: instance.id,
    id: spec.id,
    motion: spec.motion,
    axis: axis.toArray(),
    pivot: pivot.toArray(),
  };
}

type InteractionWorld = Pick<AshfoxRegionalWorldHandle, 'leafRevision' | 'poseLeaf'> & {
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
  const own = item.leaf
    ? first?.entity === item.leaf.placement && first.frame === item.leaf.id
    : first?.entity === item.target.id;
  if (ray.status !== 'miss' && !(ray.status === 'hit' && own)) return;
  return Math.round((4 * facing - distance / view.reach) * 10000);
}

function interactionMotion(world: InteractionWorld, slot: InteractionSlot, input: InteractionStep) {
  const {
    state,
    item: { leaf },
  } = slot;
  if (!leaf || !state.moving) return;
  const goal = state.active ? leaf.open : leaf.closed;
  const delta = goal - state.value;
  if (!delta) return { ...state, moving: false, blocked: false };
  const value = Math.abs(delta) <= leaf.step ? goal : state.value + Math.sign(delta) * leaf.step;
  if (
    input.bodies.some((body) => interactionBlocked(world.spatial, leaf, value - state.value, body))
  ) {
    const reverse = leaf.obstruction === 'reverse';
    return {
      ...state,
      active: reverse ? !state.active : state.active,
      moving: reverse,
      blocked: true,
    };
  }
  const expectedRevision = world.leafRevision(leaf.placement);
  if (expectedRevision === undefined) return;
  const placementRevision = world.poseLeaf({
    placement: leaf.placement,
    leaf: leaf.id,
    value,
    expectedRevision,
    generation: world.spatial.revision.generation,
  });
  return placementRevision === undefined
    ? undefined
    : {
        ...state,
        placementRevision,
        value,
        blocked: false,
        moving: value !== goal,
      };
}

/** One owner per world. Call once per EntitySimulation tick with resolved capsule
 * chords. Use state(target) after the step for the final placement and passage. */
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
      if (state.moving) return;
      const { revision, active, blocked, value } = state;
      if (revision) interactions.push({ id: item.target.id, revision, active, blocked, value });
    }
    for (const actor of actors) {
      const sequence = this.sequences.get(interactionKey(actor));
      if (sequence) sequences.push({ id: actor.id, sequence });
    }
    return { interactions, sequences };
  }
  /** Seed an isolated owner, publishing door positions through the placement writer. */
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
      const l = item.leaf;
      if (!l) continue;
      const expectedRevision = world.leafRevision(l.placement);
      if (
        expectedRevision === undefined ||
        world.poseLeaf({
          placement: l.placement,
          leaf: l.id,
          value: row.value,
          expectedRevision,
          generation: world.spatial.revision.generation,
        }) === undefined
      )
        return false;
    }
    this.sync(world, targets);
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

  private sync(world: InteractionWorld, targets: readonly Interactable[]) {
    const live = new Map<string, InteractionSlot>();
    for (const item of targets) {
      const { leaf } = item,
        key = interactionKey(item.target);
      const placementRevision = leaf && world.leafRevision(leaf.placement);
      const old = this.slots.get(key)?.state;
      if (
        leaf &&
        (placementRevision === undefined ||
          !(leaf.step > 0) ||
          ![leaf.step, leaf.open, leaf.closed, leaf.initial, ...leaf.pivot, ...leaf.axis].every(
            Number.isFinite,
          ) ||
          (leaf.motion === 'hinge' &&
            Math.abs(new THREE.Vector3(...leaf.axis).lengthSq() - 1) > 1e-10) ||
          (old && old.placementRevision !== placementRevision))
      )
        continue;
      const state = old ?? {
        revision: 0,
        active: !!leaf && leaf.initial === leaf.open,
        moving: false,
        blocked: false,
        value: leaf?.initial ?? 0,
        placementRevision,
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
    if (use && (item.occupied || state.moving || (item.exclusive && state.active)))
      return result('busy');
    if (!permit(command)) return result('denied');
    if (use)
      slot.state = {
        ...state,
        revision: state.revision + 1,
        active: state.blocked ? state.active : !state.active,
        moving: !!item.leaf,
        blocked: false,
      };
    return result('accepted');
  }

  private move(world: InteractionWorld, input: InteractionStep) {
    for (const [key, slot] of this.slots) {
      if (!slot.state.moving) continue;
      const change = interactionMotion(world, slot, input);
      if (!change) this.slots.delete(key);
      else slot.state = { ...change, revision: change.revision + 1 };
    }
    for (const slot of this.slots.values()) {
      const {
        state,
        item: { leaf, passage },
      } = slot;
      const traversable = !!passage && world.spatial.query(passage).status === 'miss';
      const placementRevision = leaf && world.leafRevision(leaf.placement);
      if (state.traversable !== traversable || state.placementRevision !== placementRevision)
        slot.state = {
          ...state,
          traversable,
          placementRevision,
          revision: state.revision + 1,
        };
    }
  }

  step(world: InteractionWorld, input: InteractionStep) {
    if (this.stepping || !Number.isSafeInteger(input.tick) || input.tick <= this.tick) return;
    this.stepping = true;
    this.tick = input.tick;
    try {
      this.sync(world, input.targets);
      const focus = this.discover(world, input.views);
      const decisions = input.commands.map((command) => this.resolve(command, input.permit));
      this.move(world, input);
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
