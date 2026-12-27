/**
 * In the fixed callback use the existing simulation tick and absolute metres.
 * Bind once from the decoded placement, then submit each live use point and
 * the resolved motor chords in stable order. Keep a single writer per leaf.
 *
 *     const use = new Interactions();
 *     const leaf = bindInteractionLeaf(instance, spec, blockMeters, {
 *       initial: spec.rest, closed: 0, open: 90, step: 3, obstruction: 'reverse'
 *     });
 *     const events = use.step(world, { tick, views, bodies, commands, permit,
 *       targets: [{ target, point, prompt, leaf, passage }] });
 *     const current = use.state(target);
 *
 * On eviction save the last committed value and supply it as initial when
 * binding the replacement generation. The placement owns aperture updates.
 * A passage is a host-sized clearance cast through that same placement.
 */
import type { InstanceId } from '../../../adapters/v185';
import type { SpatialPoint, SpatialQuery } from '../../../adapters/v185';
import type { InteractionBody, InteractionLeaf } from '../../../adapters/v185';

/** One game-defined use point in absolute metres. Keep handles stable while resident.
 * Supply a new generation on replacement. Omission cancels pending motion and focus. */
export interface Interactable {
  readonly target: InstanceId;
  readonly point: SpatialPoint;
  readonly prompt: string;
  readonly occupied?: boolean;
  readonly exclusive?: boolean;
  readonly leaf?: InteractionLeaf;
  /** Optional game-selected clearance cast, sampled after all placement writes. */
  readonly passage?: SpatialQuery;
}

export interface InteractionView {
  readonly actor: InstanceId;
  readonly eye: SpatialPoint;
  readonly forward: SpatialPoint;
  readonly reach: number;
  readonly minCosine: number;
}

export interface InteractionCommand {
  readonly actor: InstanceId;
  readonly target: InstanceId;
  /** Positive, strictly increasing per actor generation. */
  readonly sequence: number;
  readonly expectedRevision: number;
  readonly action: 'inspect' | 'use';
}

export interface InteractionState {
  readonly revision: number;
  readonly active: boolean;
  readonly moving: boolean;
  readonly blocked: boolean;
  readonly value: number;
  readonly placementRevision?: number;
  readonly traversable: boolean;
}

export interface InteractionResult {
  readonly command: InteractionCommand;
  readonly status: 'accepted' | 'denied' | 'busy' | 'stale';
  readonly state?: InteractionState;
}

export interface InteractionFocus {
  readonly actor: InstanceId;
  readonly target: InstanceId;
  readonly phase: 'enter' | 'stay' | 'exit';
  readonly prompt: string;
}

/** Supply live snapshots in stable simulation order. Confirm permission without
 * side effects. Grant only on an accepted use result, after the step returns. */
export interface InteractionStep {
  readonly tick: number;
  readonly views: readonly InteractionView[];
  readonly targets: readonly Interactable[];
  readonly bodies: readonly InteractionBody[];
  readonly commands: readonly InteractionCommand[];
  readonly permit: (command: InteractionCommand) => boolean;
}
