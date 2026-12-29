import { analyzeProjectAnimationCapabilities } from '../../animation/capability/project';
import type { ProjectAnimationCapabilityReport } from '../../animation/capability/types';
import type { AnimationEffect } from '../../model';
import type { FindingSink, InvariantFinding } from '../../validation/contract';
import type { ExportAdaptedDocument } from '../adapter';
import { targetDisplayName } from './profile';

const MAX_TARGET_ANIMATION_SAMPLES = 1_000_000;
const MAX_TARGET_ANIMATION_OUTPUT_SCALARS = 8_000_000;

type AnimationClip = ExportAdaptedDocument['animations'][string];
type TriggerChannel = AnimationClip['triggers'][string];
type ErrorExtra = Partial<Pick<InvariantFinding, 'entityIds' | 'clipIds' | 'fix'>>;

const addError = (
  add: FindingSink,
  path: string,
  message: string,
  extra?: ErrorExtra,
  code: InvariantFinding['code'] = 'format.unsupported_data',
): void => add({ code, severity: 'error', path, message, ...extra });

const clipSampleCount = (clip: AnimationClip): number => {
  const sampleProduct = clip.durationSeconds * clip.fps;
  return Number.isFinite(sampleProduct) &&
    sampleProduct >= 0 &&
    sampleProduct <= Number.MAX_SAFE_INTEGER - 1
    ? Math.ceil(sampleProduct) + 1
    : Number.POSITIVE_INFINITY;
};

const exceedsOutputBudget = (outputScalars: number, totalOutputScalars: number): boolean =>
  !Number.isSafeInteger(outputScalars) ||
  outputScalars > MAX_TARGET_ANIMATION_OUTPUT_SCALARS ||
  totalOutputScalars > MAX_TARGET_ANIMATION_OUTPUT_SCALARS - outputScalars;

const validateClipChannelSamples = (
  clip: AnimationClip,
  sampleCount: number,
  totals: { samples: number; outputScalars: number },
  add: FindingSink,
): boolean => {
  const animatedChannels = Object.values(clip.channels).filter((ch) => ch.keys.length > 0);
  if (animatedChannels.length === 0) return true;
  const fix = 'Reduce animated channels, duration, or FPS before exporting this target.';
  if (sampleCount > MAX_TARGET_ANIMATION_SAMPLES / animatedChannels.length) {
    addError(
      add,
      `animations.${clip.id}.channels`,
      'Animated channels exceed the bounded target sampling budget.',
      { clipIds: [clip.id], fix },
    );
    return true;
  }
  totals.samples += sampleCount * animatedChannels.length;
  const outputScalars = animatedChannels.reduce(
    (sum, ch) => sum + sampleCount * (ch.property === 'rotation' ? 4 : 3),
    0,
  );
  if (exceedsOutputBudget(outputScalars, totals.outputScalars)) {
    addError(
      add,
      `animations.${clip.id}.channels`,
      'Animation output allocations exceed the bounded target output budget.',
      { clipIds: [clip.id], fix },
    );
    return true;
  }
  totals.outputScalars += outputScalars;
  if (totals.samples > MAX_TARGET_ANIMATION_SAMPLES) {
    addError(add, 'animations', 'Project animation sampling exceeds the bounded target budget.', {
      clipIds: [clip.id],
      fix: 'Reduce animation duration, FPS, or channel count before exporting this target.',
    });
    return false;
  }
  return true;
};

const validateAnimationSamplingBudget = (
  document: ExportAdaptedDocument,
  add: FindingSink,
): void => {
  const totals = { samples: 0, outputScalars: 0 };
  for (const clip of Object.values(document.animations)) {
    const sampleCount = clipSampleCount(clip);
    if (!Number.isSafeInteger(sampleCount) || sampleCount > MAX_TARGET_ANIMATION_SAMPLES) {
      addError(
        add,
        `animations.${clip.id}.durationSeconds`,
        'Animation duration and FPS exceed the bounded target sampling budget.',
        { clipIds: [clip.id], fix: 'Reduce duration or FPS before exporting this target.' },
      );
      continue;
    }
    if (!validateClipChannelSamples(clip, sampleCount, totals, add)) return;
  }
};

const validateClipChannel = (
  document: ExportAdaptedDocument,
  targetName: 'glTF' | 'Bedrock' | 'GeckoLib 5',
  clipId: string,
  channelId: string,
  channel: AnimationClip['channels'][string],
  visibleNodeIds: ReadonlySet<string>,
  targetProperties: Map<string, string>,
  add: FindingSink,
): void => {
  const isActor = targetName !== 'glTF';
  const channelPath = `animations.${clipId}.channels.${channelId}`;
  const target = document.scene.nodes[channel.targetNodeId];
  const visible = target !== undefined && visibleNodeIds.has(target.id);
  if (channel.keys.length > 0 && !visible) {
    const reason =
      target === undefined
        ? 'does not resolve to a scene node and would be omitted.'
        : 'is hidden and would be omitted.';
    addError(
      add,
      `${channelPath}.targetNodeId`,
      `${targetName} animation channel target "${channel.targetNodeId}" ${reason}`,
      { entityIds: [target?.id ?? channel.targetNodeId], clipIds: [clipId] },
    );
  }
  if (isActor ? target && !visible : !visibleNodeIds.has(channel.targetNodeId)) return;
  if (isActor && target && target.kind !== 'bone') {
    addError(
      add,
      `${channelPath}.targetNodeId`,
      `${targetName} transform channels may only target bones.`,
      { entityIds: [channel.targetNodeId], clipIds: [clipId] },
    );
  }
  const propKey = `${channel.targetNodeId}:${channel.property}`;
  if (targetProperties.has(propKey)) {
    addError(
      add,
      channelPath,
      isActor
        ? `${targetName} allows one ${channel.property} channel per bone and clip.`
        : 'glTF allows one animation channel per node transform path.',
      { clipIds: [clipId] },
      'animation.channel_duplicate',
    );
  }
  targetProperties.set(propKey, channelId);
};

const validateLocatorKeyframe = (
  document: ExportAdaptedDocument,
  targetName: 'Bedrock' | 'GeckoLib 5',
  clip: AnimationClip,
  trigger: TriggerChannel,
  keyIndex: number,
  keyframe: TriggerChannel['keys'][number],
  visibleNodeIds: ReadonlySet<string>,
  add: FindingSink,
): void => {
  const values = Array.isArray(keyframe.value) ? keyframe.value : [keyframe.value];
  for (const [effectIndex, value] of values.entries()) {
    const effect = value as AnimationEffect;
    if (effect.locatorId === undefined) continue;
    const locator = document.scene.nodes[effect.locatorId];
    if (locator !== undefined && visibleNodeIds.has(locator.id)) continue;
    const valuePath = Array.isArray(keyframe.value) ? `.value[${effectIndex}]` : '.value';
    addError(
      add,
      `animations.${clip.id}.triggers.${trigger.id}.keys[${keyIndex}]${valuePath}.locatorId`,
      `${targetName} ${trigger.type} effect locator "${effect.locatorId}" is hidden and would be omitted.`,
      { entityIds: [effect.locatorId], clipIds: [clip.id] },
    );
  }
};

const validateAnimationLocatorVisibility = (
  document: ExportAdaptedDocument,
  targetName: 'Bedrock' | 'GeckoLib 5',
  visibleNodeIds: ReadonlySet<string>,
  add: FindingSink,
): void => {
  for (const clip of Object.values(document.animations)) {
    for (const trigger of Object.values(clip.triggers)) {
      if (trigger.type !== 'sound' && trigger.type !== 'particle') continue;
      for (const [keyIndex, keyframe] of trigger.keys.entries()) {
        validateLocatorKeyframe(
          document,
          targetName,
          clip,
          trigger,
          keyIndex,
          keyframe,
          visibleNodeIds,
          add,
        );
      }
    }
  }
};

export const validateAnimationExportCapabilities = (
  document: ExportAdaptedDocument,
  visibleNodeIds: ReadonlySet<string>,
  add: FindingSink,
): ProjectAnimationCapabilityReport => {
  validateAnimationSamplingBudget(document, add);
  const targetName = targetDisplayName(document.formatProfile.id);
  if (targetName !== null) {
    for (const clip of Object.values(document.animations)) {
      const targetProperties = new Map<string, string>();
      for (const [channelId, channel] of Object.entries(clip.channels)) {
        validateClipChannel(
          document,
          targetName,
          clip.id,
          channelId,
          channel,
          visibleNodeIds,
          targetProperties,
          add,
        );
      }
    }
    if (targetName !== 'glTF') {
      validateAnimationLocatorVisibility(document, targetName, visibleNodeIds, add);
    }
  }
  const report = analyzeProjectAnimationCapabilities(document, document.formatProfile.id);
  for (const clip of report.clips) {
    for (const issue of clip.exportIssues) {
      addError(
        add,
        issue.path,
        issue.message,
        { clipIds: [issue.clipId] },
        issue.code === 'timestamp_collision' ? 'animation.key_order' : 'format.unsupported_data',
      );
    }
  }
  return report;
};
