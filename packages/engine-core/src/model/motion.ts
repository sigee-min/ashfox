import type { MotionPurpose, CueSemantic } from '../../../library/sdk/language/motion';
export type { MotionPurpose } from '../../../library/sdk/language/motion';
import { compareText } from '@ashfox/internal-contracts';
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

export interface MotionCue {
  semantic?: CueSemantic;
  foot?: string;
  dedup?: number;
  kind: 'sound' | 'vfx' | 'event';
  time: number;
  endTime?: number;
  name: string;
  anchor?: string;
  payload?: Readonly<Record<string, string | number | boolean>>;
}

const cueIdentity = (cue: MotionCue): string =>
  JSON.stringify([
    cue.time,
    cue.semantic,
    cue.foot,
    cue.kind,
    cue.name,
    cue.anchor,
    cue.endTime,
    cue.payload && Object.entries(cue.payload).sort(([a], [b]) => compareText(a, b)),
  ]);

/**
 * Preserve every authored record at its exact time, including equal records.
 * Only generated cues deduplicate against other generated cues. Stable time
 * ordering retains declaration order for ties, with authored cues before generated ones.
 */
export const normalizeMotionCues = (
  duration: number,
  authored: readonly MotionCue[],
  generated: readonly MotionCue[] = [],
): readonly MotionCue[] => {
  const cues = authored.map((cue) => ({ ...cue }));
  const seenGenerated = new Set<string>();
  for (const cue of generated) {
    const key = cueIdentity(cue);
    if (seenGenerated.has(key)) continue;
    seenGenerated.add(key);
    cues.push({ ...cue });
  }
  // Equal semantic edges share one clip-local key. The end and start meet at a loop seam.
  const groups = new Map<string, number>();
  for (const cue of cues) {
    if (!cue.semantic) continue;
    const key = JSON.stringify([
      cue.semantic,
      cue.kind,
      cue.foot ?? cue.anchor,
      cue.time === duration ? 0 : cue.time,
    ]);
    const group = groups.get(key) ?? groups.size;
    groups.set(key, group);
    cue.dedup = group;
  }
  return cues.sort((a, b) => a.time - b.time);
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

/** Collects target node IDs referenced by animation channels (optionally requiring non-empty keys). */
export const collectAnimatedNodeIds = (
  source: { readonly animations: Readonly<Record<string, AnimationClip>> },
  requireKeys = false,
): ReadonlySet<string> =>
  new Set(
    Object.values(source.animations).flatMap((clip) =>
      Object.values(clip.channels).flatMap((channel) =>
        !requireKeys || channel.keys.length > 0 ? [channel.targetNodeId] : [],
      ),
    ),
  );
