import type { AnimationClip, TransformChannel } from '../../model';
import { transformChannelClosesLoop } from '../loopClosure';

export const CANONICAL_IDLE_CLIP_NAME = 'idle';

const isFiniteNumericVec3 = (value: unknown): value is readonly [number, number, number] =>
  Array.isArray(value) &&
  value.length === 3 &&
  value.every((component) => typeof component === 'number' && Number.isFinite(component));

const transformChannelNumericallyCloses = (
  channel: TransformChannel,
  durationSeconds: number,
): boolean => {
  const keys = [...channel.keys].sort((left, right) => left.timeSeconds - right.timeSeconds);
  return (
    isFiniteNumericVec3(keys[0]?.value) &&
    isFiniteNumericVec3(keys.at(-1)?.value) &&
    transformChannelClosesLoop(channel, durationSeconds)
  );
};

export const idleClipNumericallyCloses = (clip: AnimationClip): boolean => {
  const channels = Object.values(clip.channels);
  return (
    clip.name === CANONICAL_IDLE_CLIP_NAME &&
    clip.loop === 'loop' &&
    channels.length > 0 &&
    channels.every((channel) => transformChannelNumericallyCloses(channel, clip.durationSeconds))
  );
};
