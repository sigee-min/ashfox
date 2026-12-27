import type { EntityCue, EntityFrame, InstanceId } from '../../../adapters/v185';
import type { SpatialHit, SpatialPoint } from '../../../adapters/v185';

/** Spheres in metres along a weapon or over a hit zone. Supply consecutive absolute
 * rigid bone/socket poses after resolved travel, including support motion. Rotation
 * follows the shortest arc. Split turns of a half turn or more at the source. */
export interface CombatSphere {
  readonly previous: EntityFrame;
  readonly current: EntityFrame;
  readonly offset: SpatialPoint;
  readonly radius: number;
}

export interface HurtVolume extends CombatSphere {
  readonly region: string;
  readonly surface: SpatialHit['surface'];
  readonly blocking?: boolean;
}

/** Supply all resident participants each step. Their posed volumes replace their
 * movement colliders. Include equipped spatial IDs in the same exclusion set. */
export interface CombatBody {
  readonly instance: InstanceId;
  readonly equipment?: readonly string[];
  readonly attacks: readonly CombatSphere[];
  readonly hurt: readonly HurtVolume[];
}

export type CombatCue = Pick<
  EntityCue,
  | 'instance'
  | 'generation'
  | 'cycle'
  | 'eventId'
  | 'semantic'
  | 'edge'
  | 'reason'
  | 'time'
  | 'startSeconds'
  | 'endSeconds'
>;

/** Absolute muzzle at release. A ray uses the whole displacement at one instant.
 * Ballistics use m/s, m/s² and seconds. A zero radius is a point. */
export type CombatShot = {
  readonly origin: SpatialPoint;
  readonly radius: number;
} & (
  | { readonly kind: 'ray'; readonly displacement: SpatialPoint }
  | {
      readonly kind: 'ballistic';
      readonly velocity: SpatialPoint;
      readonly gravity: SpatialPoint;
      readonly lifetime: number;
    }
);

export interface CombatContact {
  readonly action: Pick<CombatCue, 'instance' | 'generation' | 'cycle' | 'eventId'>;
  readonly time: number;
  /** Distance along an instantaneous ray, zero for timed sweeps. */
  readonly distance: number;
  readonly point: SpatialPoint;
  readonly normal: SpatialPoint;
  readonly target?: InstanceId;
  /** Hurt region or spatial feature ID. */
  readonly region: string;
  readonly surface: SpatialHit['surface'];
  readonly materialKey: string;
  readonly blocking: boolean;
  readonly immune: boolean;
}
