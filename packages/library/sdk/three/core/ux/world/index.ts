import * as THREE from 'three';
import type { SpatialPoint } from '../../../../spec/spatial';
import type {
  InteractionCommand,
  InteractionFocus,
  InteractionResult,
  InteractionStep,
} from '../../../../spec/gameplay/interact';
import type { Interactions } from '../../gameplay/interact';
import type { InputFocus } from '../focus';

/** Grid cell at the centre of the local bottom face. Supply the host's
 * current support, footprint and collision decision for this exact pose. */
export interface WorldPlacement {
  readonly cell: SpatialPoint;
  readonly turns: 0 | 1 | 2 | 3;
  readonly verdict: 'valid' | 'denied' | 'pending';
}

/** Render-only mesh. Supply the actual geometry in block units relative to
 * the pivot. Reuse one translucent material per verdict. Pair with a check,
 * cross or hourglass sprite so the decision survives monochrome display. */
export function placementGhost(
  geometry: THREE.BufferGeometry,
  material: THREE.Material,
  proposal: WorldPlacement,
  blockMeters: number,
) {
  const mesh = new THREE.Mesh(geometry, material);
  mesh.raycast = () => {};
  return placementPose(mesh, proposal, blockMeters);
}

/** Align a model root to the same grid pivot as a single-mesh preview. */
export function placementPose<T extends THREE.Object3D>(
  mesh: T,
  proposal: WorldPlacement,
  blockMeters: number,
) {
  const [x, y, z] = proposal.cell;
  mesh.position.set(x + 0.5, y, z + 0.5).multiplyScalar(blockMeters);
  mesh.scale.setScalar(blockMeters);
  mesh.rotation.y = (proposal.turns * Math.PI) / 2;
  return mesh;
}

export interface WorldAction {
  /** Current binding and localized short verb from the host. */
  readonly glyph: string;
  readonly verb: string;
  /** Press starts a hold. Omit progress on release or cancellation. */
  readonly pressed?: boolean;
  readonly progress?: number;
  readonly placement?: WorldPlacement;
}
export interface WorldUse {
  readonly command: InteractionCommand;
  readonly placement?: WorldPlacement;
}

function sameWorldUse(a: InteractionCommand | undefined, b: InteractionCommand) {
  return (
    a?.target.id === b.target.id &&
    a.target.generation === b.target.generation &&
    a.actor.id === b.actor.id &&
    a.actor.generation === b.actor.generation &&
    a.expectedRevision === b.expectedRevision
  );
}

/** One view. Consume the committed focus for this actor after Interactions.step.
 * Use the same live targets and permission predicate as the step. Pass no
 * focus on loss, eviction or exit. Supply the next unused command sequence. */
export class WorldPrompt {
  private current?: WorldUse;
  private holding = false;
  present(
    input: InputFocus,
    interactions: Interactions,
    step: InteractionStep,
    focus: InteractionFocus | undefined,
    sequence: number,
    action: WorldAction,
  ) {
    const old = this.current;
    this.current = undefined;
    if (!input.playing || !focus || focus.phase === 'exit') return;
    const { actor, target } = focus;
    const state = interactions.state(target);
    const item = step.targets.find(
      (t) => t.target.id === target.id && t.target.generation === target.generation,
    );
    if (!state || !item || state.moving || item.occupied || (item.exclusive && state.active))
      return;
    const command: InteractionCommand = {
      actor,
      target,
      sequence,
      action: 'use',
      expectedRevision: state.revision,
    };
    const same = sameWorldUse(old?.command, command);
    if (old && !same && focus.phase === 'stay') return;
    if (!step.permit(command)) return;
    this.current = { command, placement: action.placement };
    this.holding = action.progress !== undefined && (!!action.pressed || (same && this.holding));
    return {
      glyph: action.glyph,
      verb: action.verb,
      ring: this.holding ? THREE.MathUtils.clamp(action.progress!, 0, 1) : undefined,
      placement: action.placement,
    };
  }
  /** Consume once. Submit the command to the next Interactions.step with
   * current targets and a permit that checks this pose again. Bind the live
   * edit authority here when available. Only grant on acceptance. */
  commit(
    input: InputFocus,
    submit: (request: WorldUse) => InteractionResult['status'],
  ): InteractionResult['status'] {
    const use = this.current;
    this.current = undefined;
    if (!use || !input.playing) return 'stale';
    if (use.placement?.verdict === 'pending') return 'busy';
    if (use.placement?.verdict === 'denied') return 'denied';
    return submit(use);
  }
}
