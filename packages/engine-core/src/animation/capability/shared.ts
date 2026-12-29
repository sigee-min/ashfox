import { compareText } from '@ashfox/internal-contracts';
import type { AnimationClip } from '../../model';
import type {
  AnimationExportAdaptation,
  AnimationExportAdaptationCode,
  AnimationExportAdaptationDisposition,
  AnimationExportIssue,
  AnimationExportIssueCode,
  AnimationExportTarget,
} from './types';

export const sortedById = <T extends { readonly id: string }>(values: readonly T[]): readonly T[] =>
  [...values].sort((left, right) => compareText(left.id, right.id));

export const minecraftTimestampKey = (timeSeconds: number): string =>
  String(Number(timeSeconds.toFixed(4)));

export const timestampCollisionIndexes = (times: readonly number[]): readonly number[] => {
  const seen = new Set<string>();
  const collisions: number[] = [];
  times.forEach((timeSeconds, index) => {
    if (!Number.isFinite(timeSeconds)) return;
    const key = minecraftTimestampKey(timeSeconds);
    if (seen.has(key)) collisions.push(index);
    seen.add(key);
  });
  return collisions;
};

export const exportIssue = (
  targetId: AnimationExportTarget,
  clip: AnimationClip,
  code: AnimationExportIssueCode,
  path: string,
  message: string,
  ids: Pick<AnimationExportIssue, 'channelId' | 'triggerId' | 'keyframeId'> = {},
): AnimationExportIssue => ({
  code,
  targetId,
  clipId: clip.id,
  path,
  message,
  ...ids,
});

export const exportAdaptation = (
  targetId: AnimationExportTarget,
  clip: AnimationClip,
  disposition: AnimationExportAdaptationDisposition,
  code: AnimationExportAdaptationCode,
  path: string,
  message: string,
  ids: Pick<AnimationExportAdaptation, 'channelId' | 'keyframeId'> = {},
): AnimationExportAdaptation => ({
  disposition,
  code,
  targetId,
  clipId: clip.id,
  path,
  message,
  ...ids,
});
