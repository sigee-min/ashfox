import type { SpatialPoint } from '../spatial';

/** A finite query window in absolute metres. The first cell centre is (min.x,min.z).
 * Heights range from min.y through top. Use a pitch no wider than a tread.
 * One Navigation per world, window and immutable CapsuleConfig. */
export interface NavigationWindow {
  readonly min: SpatialPoint;
  readonly top: number;
  readonly pitch: number;
  readonly width: number;
  readonly depth: number;
}

/** Closed world-space bounds of both old and new solids or changed tile residency. */
export interface NavigationChange {
  readonly min: SpatialPoint;
  readonly max: SpatialPoint;
}

/** Partial ends strictly closer in horizontal grid distance. Pending includes missing
 * residency or query credit. Unreachable means exhausted in this window. Cancelled,
 * invalidated and unknown handles are stale. Cost counts cardinal steps. */
export interface NavigationRoute {
  readonly status: 'path' | 'partial' | 'pending' | 'unreachable' | 'stale';
  readonly points: readonly SpatialPoint[];
  readonly cost: number;
}

/** Request with a start for A*, omit it for a shared reverse field. Before movement,
 * advance once after publishing spatial changes. Supply the complete dirty list on
 * epoch changes ([] for unrelated poses). Omission conservatively drops all spans.
 * Consume routes only after advance. Re-request stale searches, release unused handles
 * with cancel. A materialized path keeps its own local validity after search release.
 *
 *     const nav = new Navigation(window, config);
 *     const field = nav.request(goal);
 *     const group = new NavigationCrowd(crowd, config);
 *     // In the fixed callback, after spatial.frame():
 *     nav.advance(spatial, 32, changes);
 *     const path = nav.route(field, motor.motion!.position);
 *     if (path.status === 'path') group.follow(index, path, speed);
 *     // Sample all live members before steering. Follow once per assignment.
 *     group.sample(index, motor.motion!);
 *     group.steer(dt);
 *     motor.velocity = group.velocity(index);
 *     // After movement, call crowd.setTransform(index, motor.motion!.position).
 */
export type NavigationStatus = NavigationRoute['status'];
