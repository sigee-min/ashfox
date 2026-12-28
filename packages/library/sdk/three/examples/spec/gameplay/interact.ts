import type { InstanceId } from '../../../adapters/v185';
import type { SpatialPoint, SpatialQuery } from '../../../adapters/v185';

/** One game-defined use point in absolute metres. Keep handles stable while resident.
 * Supply a new generation on replacement. Omission cancels focus. */
export interface Interactable {
  readonly target: InstanceId;
  readonly point: SpatialPoint;
  readonly prompt: string;
  readonly occupied?: boolean;
  readonly exclusive?: boolean;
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
  readonly blocked: boolean;
  readonly value: number;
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
  readonly commands: readonly InteractionCommand[];
  readonly permit: (command: InteractionCommand) => boolean;
}
