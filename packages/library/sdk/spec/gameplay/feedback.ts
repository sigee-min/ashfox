import type { CueBoundary, TimelineSemantic } from '../../language/motion';
import type { ImpactResponse } from '../impact';

/**
 * A point crossing submits once, in timeline order. An event-only contact is
 * silent. No anchor means root. A named anchor must resolve before submission.
 * World captures the pose now, local follows it. Normals are +Y in that space.
 *
 * A positive lifetime in simulation seconds bounds loading and playback (2 by
 * default). Zero delta freezes expiry. Already started device audio can finish.
 * Explicit stop, action cancellation, eviction and world or scene unload end
 * all output immediately, including pending loads. Ordinary actor removal
 * cancels loads, loops, streams and attached effects. Started one-shots and
 * placed world effects and flashes finish at their last position within that lifetime.
 * Suspended browser contexts drop new audio. No device is needed to read cues.
 * Native listener distance in metres and the shared mixer decide admission by
 * priority, proximity, then recency. Effects use the resident particle budget.
 */
export interface FeedbackRequest {
  readonly sound?: string;
  readonly effect?: string;
  /** Linear RGB and lumens at the crossing, even for attached effects. Duration
   * in ticks, clamped by the light owner to 80–200 ms. Two pulses compete
   * by flux / (1 + squared eye distance), independently of resident lamps. */
  readonly flash?: NonNullable<ImpactResponse['flash']>;
  readonly attach?: 'world' | 'local';
  readonly lifetime?: number;
  readonly gain?: number;
  readonly priority?: number;
  readonly seed?: number;
}

/** One crossing of an actor's timeline with the pose of its socket at that moment. */
export interface AshfoxCueEvent {
  readonly semantic: TimelineSemantic;
  readonly instance: string;
  readonly generation: number;
  readonly eventId: string;
  readonly cue?: Readonly<{
    clip: string;
    cycle: number;
    phase: number;
    edge: CueBoundary['edge'];
  }>;
  readonly reason?: 'seek' | 'interrupt';
  readonly foot?: string;
  readonly name: string;
  readonly kind: CueBoundary['kind'];
  readonly time: number;
  readonly layer: string;
  readonly anchor?: string;
  readonly worldPosition: readonly [number, number, number];
  readonly worldQuaternion: readonly [number, number, number, number];
  readonly worldDirection: readonly [number, number, number];
  readonly data: Readonly<Record<string, string | number | boolean>>;
}

/** The host observes a bound point, as its actor's `onCue` gets it, and the stop handle. */
export interface FeedbackController<Anchor, Actor, World, Bounds> {
  readonly bindings: Map<string, FeedbackRequest>;
  /** Supply nearby opaque boxes in world metres. Without them the unshadowed
   * pulse reaches up to three metres and can illuminate through walls. */
  opaqueBounds?: (anchor: Anchor, world: World) => readonly Bounds[];
  onPlay?: (cue: AshfoxCueEvent, handle: FeedbackHandle) => void;
  /** Pass the owning actor or world to route a flash to its light pool. Without
   * a pool the other outputs still play. Ticks default to 60 Hz, also for bound points. */
  play(
    request: FeedbackRequest,
    anchor: Anchor,
    source?: Actor | World,
    tick?: number,
    ticksPerSecond?: number,
  ): FeedbackHandle;
  stop(world?: World): void;
}

export interface FeedbackHandle {
  /** Idempotent, including before the manifest or audio buffer arrives. */
  stop(): void;
}
