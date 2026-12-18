import { isIdentityScale } from '../../math/vec3';
import type { ExportAdaptedDocument } from '../contract';
import { analyzeProjectAnimationCapabilities } from '../../animation/capability/project';
import type { ProjectAnimationCapabilityReport } from '../../animation/capability/types';
import type { AnimationEffect, Vec3 } from '../../model';
import type { FindingSink, InvariantFinding } from '../../validation/contract';

const MAX_TARGET_ANIMATION_SAMPLES = 1_000_000;
const MAX_TARGET_ANIMATION_OUTPUT_SCALARS = 8_000_000;

export const addFinding = (
  add: FindingSink,
  code: InvariantFinding['code'],
  severity: InvariantFinding['severity'],
  path: string,
  message: string,
  extra?: Partial<Pick<InvariantFinding, 'entityIds' | 'assetIds' | 'clipIds' | 'fix'>>,
): void => add({ code, severity, path, message, ...extra });

export const requireIdentityScale = (
  scale: Vec3,
  nodeId: string,
  path: string,
  message: string,
  add: FindingSink,
): void => {
  if (!isIdentityScale(scale)) {
    addFinding(add, 'format.unbaked_transform', 'error', `${path}.transform.scale`, message, {
      entityIds: [nodeId],
    });
  }
};

export const requireUnmirroredCube = (
  mirror: boolean | undefined,
  nodeId: string,
  path: string,
  targetLabel: string,
  add: FindingSink,
): void => {
  if (mirror) {
    addFinding(
      add,
      'format.unsupported_data',
      'error',
      `${path}.mirror`,
      `${targetLabel} requires mirrored UVs to be baked into explicit face UVs.`,
      { entityIds: [nodeId] },
    );
  }
};

interface TargetTextureRules {
  readonly allowedTypes: readonly string[];
  readonly typeError: string;
  readonly requireSrgb?: boolean;
  readonly renderModeCheck: (mode: string) => {
    readonly code: 'format.unsupported_data' | 'format.render_mode_dropped';
    readonly severity: 'error' | 'warning';
    readonly message: string;
    readonly fix?: string;
  } | null;
}

export const validateTargetTextures = (
  document: ExportAdaptedDocument,
  rules: TargetTextureRules,
  add: FindingSink,
): void => {
  for (const [assetId, texture] of Object.entries(document.textures)) {
    const extra = { assetIds: [assetId] };
    if (!rules.allowedTypes.includes(texture.source.contentType)) {
      addFinding(
        add,
        'format.texture_type_unsupported',
        'error',
        `textures.${assetId}.source.contentType`,
        rules.typeError,
        extra,
      );
    }
    const modeIssue = rules.renderModeCheck(texture.renderMode);
    if (modeIssue) {
      addFinding(
        add,
        modeIssue.code,
        modeIssue.severity,
        `textures.${assetId}.renderMode`,
        modeIssue.message,
        {
          ...extra,
          ...(modeIssue.fix ? { fix: modeIssue.fix } : {}),
        },
      );
    }
    if (rules.requireSrgb && texture.colorSpace !== 'srgb') {
      addFinding(
        add,
        'format.unsupported_data',
        'error',
        `textures.${assetId}.colorSpace`,
        'glTF base-color and emissive texture export requires sRGB texture data.',
        extra,
      );
    }
  }
};

const clipSampleCount = (clip: ExportAdaptedDocument['animations'][string]): number => {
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
    addFinding(
      add,
      'format.unsupported_data',
      'error',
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
    addFinding(
      add,
      'format.unsupported_data',
      'error',
      `animations.${clip.id}.channels`,
      'Animation output allocations exceed the bounded target output budget.',
      { clipIds: [clip.id], fix },
    );
    return true;
  }
  totals.outputScalars += outputScalars;
  if (totals.samples > MAX_TARGET_ANIMATION_SAMPLES) {
    addFinding(
      add,
      'format.unsupported_data',
      'error',
      'animations',
      'Project animation sampling exceeds the bounded target budget.',
      {
        clipIds: [clip.id],
        fix: 'Reduce animation duration, FPS, or channel count before exporting this target.',
      },
    );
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
      addFinding(
        add,
        'format.unsupported_data',
        'error',
        `animations.${clip.id}.durationSeconds`,
        'Animation duration and FPS exceed the bounded target sampling budget.',
        {
          clipIds: [clip.id],
          fix: 'Reduce duration or FPS before exporting this target.',
        },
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
    addFinding(
      add,
      'format.unsupported_data',
      'error',
      `${channelPath}.targetNodeId`,
      `${targetName} animation channel target "${channel.targetNodeId}" ${reason}`,
      { entityIds: [target?.id ?? channel.targetNodeId], clipIds: [clipId] },
    );
  }
  if (isActor ? target && !visible : !visibleNodeIds.has(channel.targetNodeId)) return;
  if (isActor && target && target.kind !== 'bone') {
    addFinding(
      add,
      'format.unsupported_data',
      'error',
      `${channelPath}.targetNodeId`,
      `${targetName} transform channels may only target bones.`,
      { entityIds: [channel.targetNodeId], clipIds: [clipId] },
    );
  }
  const propKey = `${channel.targetNodeId}:${channel.property}`;
  if (targetProperties.has(propKey)) {
    addFinding(
      add,
      'animation.channel_duplicate',
      'error',
      channelPath,
      isActor
        ? `${targetName} allows one ${channel.property} channel per bone and clip.`
        : 'glTF allows one animation channel per node transform path.',
      { clipIds: [clipId] },
    );
  }
  targetProperties.set(propKey, channelId);
};

const validateClipChannelConstraints = (
  document: ExportAdaptedDocument,
  targetName: 'glTF' | 'Bedrock' | 'GeckoLib 5',
  clip: AnimationClip,
  visibleNodeIds: ReadonlySet<string>,
  add: FindingSink,
): void => {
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
};

type AnimationClip = ExportAdaptedDocument['animations'][string];
type TriggerChannel = AnimationClip['triggers'][string];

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
    addFinding(
      add,
      'format.unsupported_data',
      'error',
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
  targetName: 'glTF' | 'Bedrock' | 'GeckoLib 5' | null,
): ProjectAnimationCapabilityReport => {
  validateAnimationSamplingBudget(document, add);
  if (targetName !== null) {
    for (const clip of Object.values(document.animations)) {
      validateClipChannelConstraints(document, targetName, clip, visibleNodeIds, add);
    }
    if (targetName !== 'glTF') {
      validateAnimationLocatorVisibility(document, targetName, visibleNodeIds, add);
    }
  }
  const report = analyzeProjectAnimationCapabilities(document, document.formatProfile.id);
  for (const clip of report.clips) {
    for (const issue of clip.exportIssues) {
      addFinding(
        add,
        issue.code === 'timestamp_collision' ? 'animation.key_order' : 'format.unsupported_data',
        'error',
        issue.path,
        issue.message,
        { clipIds: [issue.clipId] },
      );
    }
  }
  return report;
};
