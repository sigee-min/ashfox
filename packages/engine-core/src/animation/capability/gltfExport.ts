import type { AnimationClip, TransformChannel } from '../../model';
import {
  channelUsesMolang,
  exportAdaptation,
  exportIssue,
  sortedById,
  triggerIssueCode,
} from './shared';
import type {
  AnimationExportAdaptation,
  AnimationExportAdaptationCode,
  AnimationExportIssue,
  AnimationExportTarget,
} from './types';

/** Maximum pre-step ramp duration (seconds) when lowering mixed STEP/LINEAR channels to glTF LINEAR. */
const GLTF_MIXED_STEP_MAX_RAMP_SECONDS = 0.0001;
const GLTF_MIXED_STEP_RAMP_TOL = 1e-7;
const F32_BITS = new Float32Array(1);
const U32_BITS = new Uint32Array(F32_BITS.buffer);

/**
 * Computes the serialized (Float32) pre-step timestamp strictly inside
 * `(fround(startTime), fround(endTime))` such that the ramp stays within
 * `GLTF_MIXED_STEP_MAX_RAMP_SECONDS`, or `null` when Float32 cannot represent it.
 */
const gltfMixedStepPreTime = (startTime: number, endTime: number): number | null => {
  if (!(endTime > startTime) || startTime < 0) return null;
  const fStart = Math.fround(startTime);
  const fEnd = Math.fround(endTime);
  if (!(fEnd > fStart)) return null;
  const maxRamp = GLTF_MIXED_STEP_MAX_RAMP_SECONDS + GLTF_MIXED_STEP_RAMP_TOL;
  let candidate = Math.fround(Math.max(fStart, fEnd - GLTF_MIXED_STEP_MAX_RAMP_SECONDS));
  if (fEnd - candidate > maxRamp || candidate <= fStart) {
    F32_BITS[0] = candidate;
    U32_BITS[0] = U32_BITS[0]! + 1;
    candidate = F32_BITS[0]!;
  }
  return candidate > fStart && candidate < fEnd && fEnd - candidate <= maxRamp ? candidate : null;
};

/** One lowered STEP hold: the old value holds until `preTime`, then ramps to `jumpTime`. */
interface GltfMixedStepTransition {
  readonly stepKeyIndex: number;
  readonly preTime: number;
  readonly jumpTime: number;
}

/**
 * The single owner of mixed STEP/LINEAR lowering: each `step` key followed by another key
 * yields its Float32 pre-step time and the jump key time. Throws when the bound cannot hold.
 */
export const gltfMixedStepTransitions = (channel: {
  readonly keys: readonly Pick<TransformChannel['keys'][number], 'timeSeconds' | 'interpolation'>[];
}): readonly GltfMixedStepTransition[] => {
  const transitions: GltfMixedStepTransition[] = [];
  const { keys } = channel;
  for (let i = 0; i < keys.length - 1; i += 1) {
    if (keys[i]!.interpolation !== 'step') continue;
    const jumpTime = keys[i + 1]!.timeSeconds;
    const preTime = gltfMixedStepPreTime(keys[i]!.timeSeconds, jumpTime);
    if (preTime === null) {
      throw new Error(
        `Mixed STEP/LINEAR glTF transition [${keys[i]!.timeSeconds}, ${jumpTime}] exceeds the Float32 transition bound.`,
      );
    }
    transitions.push({ stepKeyIndex: i, preTime, jumpTime });
  }
  return transitions;
};

/** True when a channel mixes only `step` and `linear` outgoing keyframe interpolations. */
export const isMixedStepLinearChannel = (channel: TransformChannel): boolean => {
  let hasStep = false;
  let hasLinear = false;
  for (const key of channel.keys) {
    if (key.interpolation === 'step') hasStep = true;
    else if (key.interpolation === 'linear') hasLinear = true;
    else return false;
  }
  return hasStep && hasLinear;
};

const canApproximateMixedStepLinear = (channel: TransformChannel): boolean => {
  const { keys } = channel;
  for (let i = 0; i < keys.length - 1; i += 1) {
    if (
      keys[i]!.interpolation === 'step' &&
      gltfMixedStepPreTime(keys[i]!.timeSeconds, keys[i + 1]!.timeSeconds) === null
    ) {
      return false;
    }
  }
  return true;
};

export const analyzeGltfClip = (
  clip: AnimationClip,
  targetId: AnimationExportTarget,
): readonly AnimationExportIssue[] => {
  const issues: AnimationExportIssue[] = [];
  for (const channel of sortedById(Object.values(clip.channels))) {
    if (channel.keys.length === 0) continue;
    const channelPath = `animations.${clip.id}.channels.${channel.id}`;
    const ids = { channelId: channel.id };
    if (channel.property === 'rotation' && channel.rotationSpace === 'entity') {
      issues.push(
        exportIssue(
          targetId,
          clip,
          'entity_rotation',
          `${channelPath}.rotationSpace`,
          'glTF animation rotations must be node-local.',
          ids,
        ),
      );
    }
    if (channelUsesMolang(channel)) {
      issues.push(
        exportIssue(
          targetId,
          clip,
          'molang',
          `${channelPath}.keys`,
          'glTF animation values must be finite numbers; Molang is Minecraft-specific.',
          ids,
        ),
      );
    }
    const firstInterp = channel.keys[0]!.interpolation;
    if (channel.keys.some((k) => k.interpolation !== firstInterp)) {
      const mixed = isMixedStepLinearChannel(channel);
      if (!mixed || !canApproximateMixedStepLinear(channel)) {
        issues.push(
          exportIssue(
            targetId,
            clip,
            'mixed_interpolation',
            `${channelPath}.keys`,
            mixed
              ? 'A mixed STEP/LINEAR channel cannot be approximated in glTF within the 0.1ms Float32 transition bound.'
              : 'A glTF sampler requires one interpolation mode per channel.',
            ids,
          ),
        );
      }
    }
    for (const kf of channel.keys) {
      const keyPath = `${channelPath}.keys.${kf.id}`;
      const kfIds = { channelId: channel.id, keyframeId: kf.id };
      if (kf.easing !== undefined) {
        issues.push(
          exportIssue(
            targetId,
            clip,
            'easing',
            `${keyPath}.easing`,
            'Core glTF cannot preserve GeckoLib keyframe easing.',
            kfIds,
          ),
        );
      }
      if (kf.preValue !== undefined || kf.postValue !== undefined) {
        issues.push(
          exportIssue(
            targetId,
            clip,
            'split_value',
            keyPath,
            'Core glTF cannot preserve split pre/post keyframe values.',
            kfIds,
          ),
        );
      }
    }
  }
  return issues;
};

const CLIP_OMISSIONS: readonly (readonly [
  AnimationExportAdaptationCode,
  string,
  (clip: AnimationClip) => boolean,
  string,
])[] = [
  [
    'channels_missing',
    'channels',
    (c) => Object.keys(c.channels).length === 0,
    'The clip has no transform channels, so core glTF omits the empty animation while the ashfox project keeps it.',
  ],
  [
    'start_delay',
    'startDelay',
    (c) => c.startDelay !== undefined,
    'Core glTF has no playback start-delay contract; the export omits it while the ashfox project keeps it.',
  ],
  [
    'loop_delay',
    'loopDelay',
    (c) => c.loopDelay !== undefined,
    'Core glTF has no playback loop-delay contract; the export omits it while the ashfox project keeps it.',
  ],
  [
    'animation_time_update',
    'animationTimeUpdate',
    (c) => c.animationTimeUpdate !== undefined,
    'Core glTF has no custom playback-time expression; the export omits it while the ashfox project keeps it.',
  ],
  [
    'blend_weight',
    'blendWeight',
    (c) => c.blendWeight !== undefined && c.blendWeight !== 1,
    'Core glTF has no clip blend-weight contract; the export omits it while the ashfox project keeps it.',
  ],
  [
    'override_previous_animation',
    'overridePreviousAnimation',
    (c) => c.overridePreviousAnimation === true,
    'Core glTF has no animation override contract; the export omits it while the ashfox project keeps it.',
  ],
];

export const analyzeGltfClipAdaptations = (
  clip: AnimationClip,
  targetId: AnimationExportTarget,
): readonly AnimationExportAdaptation[] => {
  const clipPath = `animations.${clip.id}`;
  const out: AnimationExportAdaptation[] = [];
  for (const [code, field, applies, message] of CLIP_OMISSIONS) {
    if (applies(clip))
      out.push(exportAdaptation(targetId, clip, 'omitted', code, `${clipPath}.${field}`, message));
  }
  for (const trigger of sortedById(Object.values(clip.triggers))) {
    if (trigger.keys.length === 0) continue;
    out.push(
      exportAdaptation(
        targetId,
        clip,
        'omitted',
        triggerIssueCode(trigger),
        `${clipPath}.triggers.${trigger.id}`,
        `Core glTF has no ${trigger.type} trigger contract; the export omits this track while the ashfox project keeps it.`,
        { triggerId: trigger.id },
      ),
    );
  }
  const channels = sortedById(Object.values(clip.channels));
  for (const ch of channels) {
    if (ch.keys.length === 0) {
      out.push(
        exportAdaptation(
          targetId,
          clip,
          'omitted',
          'channel_keys_missing',
          `${clipPath}.channels.${ch.id}.keys`,
          'The transform channel has no keyframes, so core glTF omits it while the ashfox project keeps it.',
          { channelId: ch.id },
        ),
      );
    }
  }
  for (const ch of channels) {
    if (ch.keys.length > 0 && isMixedStepLinearChannel(ch) && canApproximateMixedStepLinear(ch)) {
      out.push(
        exportAdaptation(
          targetId,
          clip,
          'converted',
          'mixed_interpolation',
          `${clipPath}.channels.${ch.id}.keys`,
          'Core glTF samplers allow one interpolation mode per channel; mixed STEP/LINEAR segments are lowered to LINEAR with <=0.1ms pre-step hold keys.',
          { channelId: ch.id },
        ),
      );
    }
  }
  return out;
};

/**
 * Error budgets for adaptive keyframe decimation. The visual contract is a maximum
 * rotation error of 0.15 degrees per bone; the decimation budget keeps 0.01 degrees
 * in reserve for the normalized SHORT quantization of rotation outputs.
 */
export const ROTATION_ERROR_RADIANS = (0.14 * Math.PI) / 180;
/** Translation error in exported meters (after the unit scale is applied). */
export const TRANSLATION_ERROR = 0.00049;
/** Absolute scale-factor error. */
export const SCALE_ERROR = 0.00049;
/** Longest geodesic arc a single LINEAR rotation segment may span. */
export const MAX_QUAT_CHORD_RADIANS = Math.PI / 3;
