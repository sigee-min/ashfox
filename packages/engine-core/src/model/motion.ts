import type { MotionPurpose, CueBoundary } from '../../../library/sdk/language/motion';
export type { MotionPurpose } from '../../../library/sdk/language/motion';

import type { ChannelId, ClipId, EntityId, KeyframeId } from './identity';

export const TRANSFORM_CHANNELS = ['position', 'rotation', 'scale'] as const;
export type TransformChannelProperty = (typeof TRANSFORM_CHANNELS)[number];
type KeyframeInterpolation = 'linear' | 'step' | 'catmullrom';
export type AnimationLoopMode = 'once' | 'loop' | 'hold_on_last_frame';

interface MolangExpression {
  kind: 'molang';
  source: string;
}

export type AnimationScalar = number | MolangExpression;
export type AnimationVec3 = readonly [AnimationScalar, AnimationScalar, AnimationScalar];

export interface KeyframeEasing {
  type: string;
  arguments?: readonly AnimationScalar[];
}

export interface TransformKeyframe {
  id: KeyframeId;
  timeSeconds: number;
  value: AnimationVec3;
  quaternion?: readonly [number, number, number, number];
  preValue?: AnimationVec3;
  postValue?: AnimationVec3;
  interpolation: KeyframeInterpolation;
  easing?: KeyframeEasing;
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
  rotationSpace?: 'bone' | 'entity';
  keys: readonly TransformKeyframe[];
}

interface AnimationTriggerKeyframe<TValue> {
  id: KeyframeId;
  timeSeconds: number;
  value: TValue;
}

export interface AnimationEffect {
  effect: string;
  locatorId?: EntityId;
  preEffectScript?: MolangExpression;
  bindToActor?: boolean;
}

export type AnimationEffectValue = AnimationEffect | readonly AnimationEffect[];

interface SoundTriggerTrack {
  id: ChannelId;
  type: 'sound';
  keys: readonly AnimationTriggerKeyframe<AnimationEffectValue>[];
}

interface ParticleTriggerTrack {
  id: ChannelId;
  type: 'particle';
  keys: readonly AnimationTriggerKeyframe<AnimationEffectValue>[];
}

interface TimelineTriggerTrack {
  id: ChannelId;
  type: 'timeline';
  keys: readonly AnimationTriggerKeyframe<string | readonly string[]>[];
}

export type AnimationTriggerTrack = SoundTriggerTrack | ParticleTriggerTrack | TimelineTriggerTrack;

export interface AnimationClip {
  readonly travel?: import('../../../library/sdk/language/motion').TravelCurve;
  readonly actions?: readonly string[];
  readonly purpose?: MotionPurpose;
  id: ClipId;
  name: string;
  durationSeconds: number;
  fps: number;
  loop: AnimationLoopMode;
  startDelay?: MolangExpression;
  loopDelay?: MolangExpression;
  animationTimeUpdate?: MolangExpression;
  blendWeight?: AnimationScalar;
  overridePreviousAnimation?: boolean;
  channels: Readonly<Record<ChannelId, TransformChannel>>;
  triggers: Readonly<Record<ChannelId, AnimationTriggerTrack>>;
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
