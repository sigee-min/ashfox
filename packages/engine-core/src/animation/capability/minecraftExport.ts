import type { AnimationClip, TransformChannel } from '../../model';
import { targetRotationChannel } from '../minecraftRotation';
import { minecraftCueTracks, type MinecraftCueTrack } from './minecraftCues';
import { exportIssue, sortedById, timestampCollisionIndexes } from './shared';
import type { AnimationExportIssue } from './types';

type MinecraftTarget = 'minecraft.bedrock' | 'minecraft.java.geckolib5';

interface CueKeyRef {
  readonly trigger: MinecraftCueTrack;
  readonly keyIndex: number;
}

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

const geckolibMultiValueIssues = (
  clip: AnimationClip,
  targetId: MinecraftTarget,
  trigger: MinecraftCueTrack,
  clipPath: string,
): readonly AnimationExportIssue[] => {
  if (targetId !== 'minecraft.java.geckolib5') return [];
  return trigger.keys
    .filter((keyframe) => Array.isArray(keyframe.value))
    .map((keyframe) =>
      exportIssue(
        targetId,
        clip,
        'geckolib_multi_value',
        `${clipPath}.triggers.${trigger.id}.keys.${keyframe.id}.value`,
        `GeckoLib 5 ${trigger.type} timestamps require one decoded value.`,
        { triggerId: trigger.id, keyframeId: keyframe.id },
      ),
    );
};

const cueCollisionIssues = (
  clip: AnimationClip,
  targetId: MinecraftTarget,
  entries: readonly CueKeyRef[],
  clipPath: string,
): readonly AnimationExportIssue[] =>
  timestampCollisionIndexes(
    entries.map(({ trigger, keyIndex }) => trigger.keys[keyIndex]!.timeSeconds),
  ).map((index) => {
    const { trigger, keyIndex } = entries[index]!;
    const keyframe = trigger.keys[keyIndex]!;
    return exportIssue(
      targetId,
      clip,
      'timestamp_collision',
      `${clipPath}.triggers.${trigger.id}.keys.${keyframe.id}.timeSeconds`,
      'Minecraft timestamp rounding would overwrite another effect key of the same type.',
      { triggerId: trigger.id, keyframeId: keyframe.id },
    );
  });

const cueIssues = (
  clip: AnimationClip,
  targetId: MinecraftTarget,
  clipPath: string,
): readonly AnimationExportIssue[] => {
  const issues: AnimationExportIssue[] = [];
  const cueTimesByType = new Map<MinecraftCueTrack['type'], CueKeyRef[]>();
  for (const trigger of minecraftCueTracks(clip)) {
    const entries = cueTimesByType.get(trigger.type) ?? [];
    entries.push(...trigger.keys.map((_, keyIndex) => ({ trigger, keyIndex })));
    cueTimesByType.set(trigger.type, entries);
    issues.push(...geckolibMultiValueIssues(clip, targetId, trigger, clipPath));
  }
  for (const entries of cueTimesByType.values()) {
    issues.push(...cueCollisionIssues(clip, targetId, entries, clipPath));
  }
  return issues;
};

export const analyzeMinecraftClip = (
  clip: AnimationClip,
  targetId: MinecraftTarget,
): readonly AnimationExportIssue[] => {
  const clipPath = `animations.${clip.id}`;
  const channelIssues = sortedById(Object.values(clip.channels)).flatMap((channel) => {
    const channelPath = `${clipPath}.channels.${channel.id}`;
    return [
      ...channelCollisionIssues(clip, targetId, channel, channelPath),
      ...rotationIssues(clip, targetId, channel, channelPath),
    ];
  });
  return [...channelIssues, ...cueIssues(clip, targetId, clipPath)];
};
