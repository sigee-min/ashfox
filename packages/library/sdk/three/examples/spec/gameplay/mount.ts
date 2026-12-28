/**
 * The host supplies one frozen collision snapshot and live port bindings per fixed
 * step. Use spatialSockets(carrier) to bind each socket and its absolute bone
 * frame. Keep that binding through animation, including when its entrance closes.
 * Space dimensions, offsets and positions are metres. Ticks count fixed intervals.
 *
 * For bay_courser, select its seat and bind trail_scout with a root offset of
 * [0, -9.9 / 16, 0]. Present mount once from the left, loop ride while seated
 * and present dismount once in the same saddle frame before releasing it.
 * The hand grips meet rein_l/r and the foot anchors meet stirrup_l/r. Bind
 * motor dimensions and occupied head, arm and leg probes in rider.
 *
 *     const mounts = new Mounts(host);
 *     const token = mounts.reserve(rider, vehicle, space.id);
 *     // While approaching, cancel(token) abandons the claim without moving the root.
 *     const next = token === undefined ? undefined :
 *       mounts.board(world, token, previous, reach, tick);
 *
 * Process lifecycle changes with maintain before commands. A commit consumes the
 * claim even on failure. The previous attachment survives a failed transfer or
 * exit. In EntitySimulation's move callback, return the accepted root exactly
 * once. Suspend the free motor while attached. Call drive before proposing carrier
 * motion, follow on the posed bone and view on the presentation bone. A blocked
 * follow vetoes the carrier move. Feed the release velocity to the free motor
 * as a one-shot impulse. The host chooses landings and holds displaced actors
 * until it can recover them on resident, checked geometry.
 */
import type { GameSpace } from '../../../adapters/v185';
import type { SpatialPoint } from '../../../adapters/v185';
import type { CapsuleConfig } from './control';
import type { EntityFrame, InstanceId } from '../../../adapters/v185';

/** The carrier generation and locator name identify one port for its lifetime.
 * Replace the generation whenever the underlying geometry changes. */
export interface MountPort {
  readonly carrier: InstanceId;
  readonly space: GameSpace;
  /** Absolute posed bone frame in metres. */
  readonly bone: EntityFrame;
  readonly driver: boolean;
}

/** The host supplies the occupied envelope of the selected pose, including
 * projecting limbs. Local capsule centres are relative to the actor root.
 * Equal endpoints give a sphere. Use a box for axis-aligned freight. */
export interface MountBody {
  readonly instance: InstanceId;
  readonly role: GameSpace['role'];
  readonly size: SpatialPoint;
  /** Free motor envelope for a rider's upright approach and landing. */
  readonly capsule?: Pick<CapsuleConfig, 'radius' | 'height'>;
  /** Root offset from the supported bottom centre in socket axes. */
  readonly offset: SpatialPoint;
  readonly probes: readonly (
    | { readonly center: SpatialPoint; readonly half: SpatialPoint }
    | {
        readonly center: SpatialPoint;
        readonly axis: SpatialPoint;
        readonly radius: number;
      }
  )[];
}

/** Absolute landing candidates, in preference order. Cast down from above the
 * desired foot or load position. Water is opt-in. */
export interface MountLanding {
  readonly above: SpatialPoint;
  readonly drop: number;
  readonly water: boolean;
}

export interface MountRelease {
  readonly frame: EntityFrame;
  readonly velocity: SpatialPoint;
  readonly support?: string;
  readonly water: boolean;
}

export type MountOperation = 'board' | 'load' | 'transfer' | 'unload' | 'dismount';

/** Host-defined control values. The game maps these axes to vehicle forces. */
export interface MountInput {
  readonly steering: number;
  readonly brake: number;
  readonly propulsion: number;
}

/** Fixed-step host callbacks. Authorize is read-only. One control transition
 * transfers steering, propulsion, braking and camera focus together. */
export interface MountHost {
  active(instance: InstanceId): boolean;
  port(carrier: InstanceId, id: string): MountPort | undefined;
  authorize(action: MountOperation, occupant: InstanceId, port: MountPort): boolean;
  control(occupant: InstanceId, carrier?: InstanceId): void;
  /** Loss of the carrier releases at the last accepted pose. Hold the occupant
   * out of simulation until a free landing exists when the area is absent. */
  recover(occupant: InstanceId, last: MountRelease): void;
}
