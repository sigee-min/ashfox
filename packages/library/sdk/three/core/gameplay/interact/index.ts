import * as THREE from "three";
import type { InstanceId } from "../../../../spec/gameplay/entities";
import type {
  Interactable,
  InteractionView,
  InteractionState,
  InteractionStep,
  InteractionFocus,
  InteractionResult,
  InteractionCommand,
} from "../../../../spec/gameplay/interact";
import type { AshfoxRegionalWorldHandle } from "../../regionalTypes";
import { interactionBlocked } from "./sweep";

type InteractionWorld = Pick<
  AshfoxRegionalWorldHandle,
  "leafRevision" | "poseLeaf"
> & {
  spatial: Pick<AshfoxRegionalWorldHandle["spatial"], "query" | "revision">;
};
const interactionKey = (handle: InstanceId) =>
  JSON.stringify([handle.id, handle.generation]);
type InteractionSlot = { item: Interactable; state: InteractionState };

function interactionScore(
  world: InteractionWorld,
  view: InteractionView,
  item: Interactable,
) {
  const v = new THREE.Vector3(...item.point).sub(
    new THREE.Vector3(...view.eye),
  );
  const distance = v.length(),
    forward = new THREE.Vector3(...view.forward);
  if (!(distance > 0 && distance <= view.reach && forward.lengthSq() > 0))
    return;
  const facing = v.normalize().dot(forward.normalize());
  if (!(facing >= view.minCosine)) return;
  const ray = world.spatial.query({
    origin: view.eye,
    probe: { kind: "point" },
    path: { kind: "cast", direction: v.toArray(), travel: distance },
    exclude: view.actor.id,
    limit: 16,
    layers: ["terrain", "bridge", "model", "structure", "door"],
  });
  const first = ray.hits[0];
  const own = item.leaf
    ? first?.entity === item.leaf.placement && first.frame === item.leaf.id
    : first?.entity === item.target.id;
  if (ray.status !== "miss" && !(ray.status === "hit" && own)) return;
  return Math.round((4 * facing - distance / view.reach) * 10000);
}

function interactionMotion(
  world: InteractionWorld,
  slot: InteractionSlot,
  input: InteractionStep,
) {
  const {
    state,
    item: { leaf },
  } = slot;
  if (!leaf || !state.moving) return;
  const goal = state.active ? leaf.open : leaf.closed;
  const delta = goal - state.value;
  const value =
    Math.abs(delta) <= leaf.step
      ? goal
      : state.value + Math.sign(delta) * leaf.step;
  if (
    input.bodies.some((body) =>
      interactionBlocked(world.spatial, leaf, value - state.value, body),
    )
  ) {
    const reverse = leaf.obstruction === "reverse";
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
        const stay =
          old && interactionKey(old.target) === interactionKey(item.target);
        const rank = score + (stay ? 300 : 0);
        if (rank <= best) continue;
        best = rank;
        chosen = {
          actor: view.actor,
          target: item.target,
          prompt: item.prompt,
          phase: stay ? "stay" : "enter",
        };
      }
      if (chosen) next.set(key, chosen);
    }
    for (const [key, old] of this.focus)
      if (next.get(key)?.phase !== "stay")
        events.push({ ...old, phase: "exit" });
    this.focus = next;
    return events.concat([...next.values()]);
  }

  private resolve(
    command: InteractionCommand,
    permit: InteractionStep["permit"],
  ): InteractionResult {
    const key = interactionKey(command.actor),
      slot = this.slots.get(interactionKey(command.target));
    const result = (status: InteractionResult["status"]) => ({
      command,
      status,
      state: slot?.state,
    });
    if (
      !Number.isSafeInteger(command.sequence) ||
      command.sequence <= (this.sequences.get(key) ?? 0)
    )
      return result("stale");
    this.sequences.set(key, command.sequence);
    if (!slot || slot.state.revision !== command.expectedRevision)
      return result("stale");
    const focus = this.focus.get(key);
    if (
      !focus ||
      interactionKey(focus.target) !== interactionKey(command.target)
    )
      return result("denied");
    const { item, state } = slot;
    const use = command.action === "use";
    if (
      use &&
      (item.occupied || state.moving || (item.exclusive && state.active))
    )
      return result("busy");
    if (!permit(command)) return result("denied");
    if (use)
      slot.state = {
        ...state,
        revision: state.revision + 1,
        active: state.blocked ? state.active : !state.active,
        moving: !!item.leaf,
        blocked: false,
      };
    return result("accepted");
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
      const traversable =
        !!passage && world.spatial.query(passage).status === "miss";
      const placementRevision = leaf && world.leafRevision(leaf.placement);
      if (
        state.traversable !== traversable ||
        state.placementRevision !== placementRevision
      )
        slot.state = {
          ...state,
          traversable,
          placementRevision,
          revision: state.revision + 1,
        };
    }
  }

  step(world: InteractionWorld, input: InteractionStep) {
    if (
      this.stepping ||
      !Number.isSafeInteger(input.tick) ||
      input.tick <= this.tick
    )
      throw new Error("Invalid interaction step");
    this.stepping = true;
    this.tick = input.tick;
    try {
      this.sync(world, input.targets);
      const focus = this.discover(world, input.views);
      const results = input.commands.map((command) =>
        this.resolve(command, input.permit),
      );
      this.move(world, input);
      return { tick: this.tick, focus, results };
    } finally {
      this.stepping = false;
    }
  }
}
