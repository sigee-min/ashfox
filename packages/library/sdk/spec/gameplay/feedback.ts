import type { EntityCue } from './entities';

/**
 * A point crossing submits once in fixed-step order. An event-only contact is
 * silent. No anchor means root. A named anchor must resolve before submission.
 * World captures the pose now, local follows it. Normals are +Y in that space.
 *
 * A positive lifetime in simulation seconds bounds loading and playback (2 by
 * default). Zero delta freezes expiry. Already started device audio can finish.
 * Explicit stop, action cancellation, eviction and world or scene unload end
 * all output immediately, including pending loads. Ordinary actor removal
 * cancels loads, loops, streams and attached effects. Started one-shots and
 * placed world effects finish at their last position within the same lifetime.
 * Suspended browser contexts drop new audio. No device is needed to read cues.
 * Native listener distance in metres and the shared mixer decide admission by
 * priority, proximity, then recency. Effects use the resident particle budget.
 */
export interface FeedbackRequest {
  readonly sound?: string;
  readonly effect?: string;
  readonly attach?: 'world' | 'local';
  readonly lifetime?: number;
  readonly gain?: number;
  readonly priority?: number;
  readonly seed?: number;
}

/** The host observes the same occurrence and stop handle as the dispatcher. */
export interface FeedbackController<Anchor, Actor, World> {
  readonly bindings: Map<string, FeedbackRequest>;
  onPlay?: (cue: EntityCue, handle: FeedbackHandle) => void;
  play(
    request: FeedbackRequest,
    anchor: Anchor,
    source?: Actor | World,
    tick?: number,
  ): FeedbackHandle;
  stop(world?: World): void;
}

export interface FeedbackHandle {
  /** Idempotent, including before the manifest or audio buffer arrives. */
  stop(): void;
}
