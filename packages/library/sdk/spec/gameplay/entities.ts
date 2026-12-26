import type { CueBoundary, LocalTravel } from '../../language/motion';
import type { SpatialInstance } from '../spatial';

/** Stable across residency changes. Generations increase across all reservations in one simulation. */
export interface InstanceId {
  readonly id: string;
  readonly generation: number;
}

export type EntityFrame = SpatialInstance['root'];
export type EntityStatus = 'loading' | 'active' | 'removed';

export interface EntityAction {
  readonly clip: string;
  readonly priority: number;
  readonly loop?: boolean;
  readonly extractTravel?: boolean;
  readonly interruptible?: boolean;
}

export type EntityCommand = {
  readonly instance: InstanceId;
} & (
  | { readonly kind: 'ready' }
  | { readonly kind: 'remove' }
  | { readonly kind: 'place'; readonly frame: EntityFrame }
  | { readonly kind: 'resident'; readonly value: boolean }
  | { readonly kind: 'equip'; readonly parent: InstanceId; readonly socket: string }
  | { readonly kind: 'detach' }
  | { readonly kind: 'play'; readonly action: EntityAction }
  | { readonly kind: 'cancel' }
);

/** Immutable transition delivered in command order, including replacement and cancellation. */
export interface EntityOutcome {
  readonly instance: InstanceId;
  readonly tick: number;
  readonly status: EntityStatus;
  readonly resident: boolean;
}

/** One frozen spatial epoch per fixed tick. Resolve against this frame before posing. */
export interface EntityMovement<World> {
  readonly instance: InstanceId;
  readonly previous: EntityFrame;
  readonly dt: number;
  readonly epoch: number;
  readonly world: World;
  readonly travel?: LocalTravel;
}

export interface EntityState {
  readonly instance: InstanceId;
  readonly status: EntityStatus;
  readonly resident: boolean;
  readonly action?: EntityAction;
  readonly previous: EntityFrame;
  readonly current: EntityFrame;
}

/** One boundary from the action player in the fixed interval (tick-1, tick]. */
export interface EntityCue extends CueBoundary {
  readonly instance: InstanceId;
  readonly tick: number;
  readonly startSeconds: number;
  readonly endSeconds: number;
  /** Player generation within this instance. */
  readonly generation: number;
  readonly clip: string;
  readonly cycle: number;
  readonly reason?: 'seek' | 'interrupt';
  readonly time: number;
  readonly transform: EntityFrame;
}
