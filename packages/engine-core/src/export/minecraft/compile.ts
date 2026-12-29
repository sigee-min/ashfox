import { compareText } from '@ashfox/internal-contracts';
import { minecraftCueTracks } from '../../animation/capability/minecraftCues';
import type { AnimationClip } from '../../model';
import { assertValidatedExportTargetDocument } from '../targetValidate';
import type { ExportAdaptedDocument } from '../adapter';
import { effectivelyVisibleSceneNodeIds } from '../../sceneVisibility';
import { compileMinecraftAnimationChannel } from './channel';
import { minecraftActorAnimationNames } from './names';
import type {
  MinecraftActorAnimation,
  MinecraftActorAnimationFile,
  MinecraftAnimationCompileOptions,
  MinecraftAnimationEffect,
  MinecraftBoneAnimation,
} from './types';
import { formatAnimationTimestamp } from './values';

const animatedBone = (
  document: ExportAdaptedDocument,
  targetNodeId: string,
  visibleNodeIds: ReadonlySet<string>,
) => {
  const target = document.scene.nodes[targetNodeId];
  if (!target)
    throw new Error(
      `Validated Minecraft animation target "${targetNodeId}" is missing from the scene.`,
    );
  if (target.kind !== 'bone')
    throw new Error(`Validated Minecraft animation target "${targetNodeId}" is not a bone.`);
  if (!visibleNodeIds.has(target.id))
    throw new Error(`Validated Minecraft animation target "${targetNodeId}" is hidden.`);
  return target;
};

const compileClipBones = (
  document: ExportAdaptedDocument,
  clip: AnimationClip,
  options: MinecraftAnimationCompileOptions,
  visibleNodeIds: ReadonlySet<string>,
): Record<string, MinecraftBoneAnimation> => {
  const bones: Record<string, MinecraftBoneAnimation> = {};
  const channels = Object.values(clip.channels).sort((left, right) =>
    compareText(left.id, right.id),
  );
  for (const channel of channels) {
    const target = animatedBone(document, channel.targetNodeId, visibleNodeIds);
    const bone = bones[target.name] ?? {};
    bone[channel.property] = compileMinecraftAnimationChannel(channel, options);
    bones[target.name] = bone;
  }
  return bones;
};

const clipLoop = (clip: AnimationClip): Pick<MinecraftActorAnimation, 'loop'> => {
  if (clip.loop === 'loop') return { loop: true as const };
  if (clip.loop === 'hold_on_last_frame') return { loop: 'hold_on_last_frame' as const };
  return {};
};

type CompiledEffects = Record<string, MinecraftAnimationEffect | MinecraftAnimationEffect[]>;

const compileClipCues = (
  clip: AnimationClip,
): Pick<MinecraftActorAnimation, 'sound_effects' | 'particle_effects'> => {
  const soundEffects: CompiledEffects = {};
  const particleEffects: CompiledEffects = {};
  for (const track of minecraftCueTracks(clip)) {
    const effects = track.type === 'sound' ? soundEffects : particleEffects;
    for (const keyframe of track.keys) {
      const timestamp = formatAnimationTimestamp(keyframe.timeSeconds);
      effects[timestamp] =
        'effect' in keyframe.value
          ? { effect: keyframe.value.effect }
          : keyframe.value.map(({ effect }) => ({ effect }));
    }
  }
  return {
    ...(Object.keys(soundEffects).length > 0 ? { sound_effects: soundEffects } : {}),
    ...(Object.keys(particleEffects).length > 0 ? { particle_effects: particleEffects } : {}),
  };
};

const compileClip = (
  document: ExportAdaptedDocument,
  clip: AnimationClip,
  options: MinecraftAnimationCompileOptions,
  visibleNodeIds: ReadonlySet<string>,
): MinecraftActorAnimation => {
  const bones = compileClipBones(document, clip, options, visibleNodeIds);
  return {
    ...clipLoop(clip),
    animation_length: clip.durationSeconds,
    ...(Object.keys(bones).length > 0 ? { bones } : {}),
    ...compileClipCues(clip),
  };
};

export const buildMinecraftActorAnimation = (
  document: ExportAdaptedDocument,
  options: MinecraftAnimationCompileOptions,
): MinecraftActorAnimationFile => {
  assertValidatedExportTargetDocument(document, ['bedrock', 'geckolib5']);
  const visibleNodeIds = effectivelyVisibleSceneNodeIds(document);
  const animationNames = minecraftActorAnimationNames(document);
  const animations: Record<string, MinecraftActorAnimation> = {};
  for (const clip of Object.values(document.animations).sort((left, right) =>
    compareText(left.id, right.id),
  )) {
    animations[animationNames.get(clip.id) ?? clip.name] = compileClip(
      document,
      clip,
      options,
      visibleNodeIds,
    );
  }
  return {
    format_version: options.formatVersion,
    animations,
  };
};
