import type { MotionPurpose, CueBoundary } from '../../../library/sdk/language/motion';
export type { MotionPurpose } from '../../../library/sdk/language/motion';

import type { ChannelId, ClipId, EntityId, KeyframeId, Vec3 } from './identity';

export const TRANSFORM_CHANNELS = ['position', 'rotation', 'scale'] as const;
export type TransformChannelProperty = (typeof TRANSFORM_CHANNELS)[number];
type KeyframeInterpolation = 'linear' | 'step' | 'catmullrom';
export type AnimationLoopMode = 'once' | 'loop' | 'hold_on_last_frame';

export interface TransformKeyframe {
  id: KeyframeId;
  timeSeconds: number;
  value: Vec3;
  quaternion?: readonly [number, number, number, number];
  interpolation: KeyframeInterpolation;
}

export interface MotionCue extends Omit<CueBoundary, 'phase' | 'edge'> {
  time: number;
  endTime?: number;
}

/** Gait layers can share a scheduled touchdown. Authored occurrences stay distinct. */
export const normalizeMotionCues = (
  authored: readonly MotionCue[],
  generated: readonly Omit<MotionCue, 'eventId'>[] = [],
): readonly MotionCue[] => {
  const seen = new Set<string>();
  const cues = [...authored];
  for (const cue of generated) {
    const key = JSON.stringify([cue.foot, cue.anchor, cue.name, cue.kind, cue.time]);
    if (seen.has(key)) continue;
    seen.add(key);
    cues.push({ ...cue, eventId: `contact:${key}` });
  }
  return cues;
};

export interface TransformChannel {
  id: ChannelId;
  targetNodeId: EntityId;
  property: TransformChannelProperty;
  keys: readonly TransformKeyframe[];
}

export interface AnimationClip {
  readonly motionSet?: string;
  readonly travel?: import('../../../library/sdk/language/motion').TravelCurve;
  readonly actions?: readonly string[];
  readonly purpose?: MotionPurpose;
  id: ClipId;
  name: string;
  durationSeconds: number;
  fps: number;
  loop: AnimationLoopMode;
  channels: Readonly<Record<ChannelId, TransformChannel>>;
  cues?: readonly MotionCue[];
}

/** Collects held and animated target IDs (optionally requiring non-empty keys). */
export const collectAnimatedNodeIds = (
  source: {
    readonly states?: import('../../../library/sdk/spec/gameNested').ModelStates;
    readonly animations: Readonly<Record<string, AnimationClip>>;
  },
  requireKeys = false,
): ReadonlySet<string> =>
  new Set([
    ...(source.states?.parts.map((p) => p.joint) ?? []),
    ...Object.values(source.animations).flatMap((clip) =>
      Object.values(clip.channels).flatMap((channel) =>
        !requireKeys || channel.keys.length > 0 ? [channel.targetNodeId] : [],
      ),
    ),
  ]);
