import type { AnimationClip, TransformChannel } from '../../model';
import { targetRotationChannel } from '../minecraftRotation';
import { minecraftCueGroups, type MinecraftTarget } from './minecraftCues';
import { exportIssue, sortedById, timestampCollisionIndexes } from './shared';
import type { AnimationExportIssue } from './types';

/**
 * Minecraft rotation keys have one numeric authority (minecraftRotation).
 * A linear segment the target blend cannot follow is not exported inexactly.
 */
const rotationIssues = (
  clip: AnimationClip,
  targetId: MinecraftTarget,
  channel: TransformChannel,
  channelPath: string,
): readonly AnimationExportIssue[] =>
  (targetRotationChannel(channel)?.impreciseKeyIds ?? []).map((keyframeId) =>
    exportIssue(
      targetId,
      clip,
      'rotation_precision',
      `${channelPath}.keys.${keyframeId}`,
      'Minecraft Euler keys cannot follow this rotation segment within 0.5 degrees; add keys.',
      { channelId: channel.id, keyframeId },
    ),
  );

const channelCollisionIssues = (
  clip: AnimationClip,
  targetId: MinecraftTarget,
  channel: TransformChannel,
  channelPath: string,
): readonly AnimationExportIssue[] =>
  timestampCollisionIndexes(channel.keys.map((keyframe) => keyframe.timeSeconds)).map((index) => {
    const keyframe = channel.keys[index]!;
    return exportIssue(
      targetId,
      clip,
      'timestamp_collision',
      `${channelPath}.keys.${keyframe.id}.timeSeconds`,
      'Minecraft timestamp rounding would overwrite another transform key.',
      { channelId: channel.id, keyframeId: keyframe.id },
    );
  });

export const analyzeMinecraftClip = (
  clip: AnimationClip,
  targetId: MinecraftTarget,
): readonly AnimationExportIssue[] => {
  const clipPath = `animations.${clip.id}`;
  const issues = sortedById(Object.values(clip.channels)).flatMap((channel) => {
    const channelPath = `${clipPath}.channels.${channel.id}`;
    return [
      ...channelCollisionIssues(clip, targetId, channel, channelPath),
      ...rotationIssues(clip, targetId, channel, channelPath),
    ];
  });
  if (targetId !== 'minecraft.java.geckolib5') return issues;
  for (const { type, stamp, cues } of minecraftCueGroups(clip)) {
    const first = cues[0]!;
    for (let i = 1; i < cues.length; i++) {
      const { index, cue } = cues[i]!;
      issues.push(
        exportIssue(
          targetId,
          clip,
          'geckolib_multi_value',
          `${clipPath}.cues[${index}]`,
          `GeckoLib 5 allows one ${type} per timestamp. Cue "${cue.eventId}" conflicts with ${clipPath}.cues[${first.index}] ("${first.cue.eventId}") at ${stamp}s after rounding.`,
        ),
      );
    }
  }
  return issues;
};
