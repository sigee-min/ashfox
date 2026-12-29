import type { AnimationClip, TransformChannel, Vec3 } from '../../model';
import { transformChannelClosesLoop } from '../loopClosure';

const isFiniteVec3 = (value: Vec3 | undefined): boolean =>
  value !== undefined && value.every(Number.isFinite);

const transformChannelNumericallyCloses = (
  channel: TransformChannel,
  durationSeconds: number,
): boolean => {
  const keys = [...channel.keys].sort((left, right) => left.timeSeconds - right.timeSeconds);
  return (
    isFiniteVec3(keys[0]?.value) &&
    isFiniteVec3(keys.at(-1)?.value) &&
    transformChannelClosesLoop(channel, durationSeconds)
  );
};

export const idleClipNumericallyCloses = (clip: AnimationClip): boolean => {
  const channels = Object.values(clip.channels);
  return (
    clip.loop === 'loop' &&
    channels.length > 0 &&
    channels.every((channel) => transformChannelNumericallyCloses(channel, clip.durationSeconds))
  );
};
