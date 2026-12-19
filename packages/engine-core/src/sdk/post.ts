import {
  DEFAULT_AUTO_EXPOSURE,
  POST_CONTRACT_VERSION,
  POST_QUALITY_TIERS,
  TEMPORAL_CAMERA_CONTRACT_VERSION,
  TEMPORAL_CAMERA_TIERS,
  type PostTierSpec,
  type TemporalCameraTierSpec,
} from '../../../library/sdk/spec/post';
import type { LookQualityTier } from '../../../library/sdk/spec/look';
import { shaderDefines } from './shaderDefines';

const fmt = (value: number): string => (Number.isInteger(value) ? `${value}.0` : String(value));

const tierEntries = (
  tier: LookQualityTier,
  spec: PostTierSpec,
  cam: TemporalCameraTierSpec,
): [string, string][] => {
  const tag = tier.toUpperCase();
  return [
    [`POST_${tag}_SSR_STEPS`, String(spec.ssrSteps)],
    [`POST_${tag}_GTAO_DIRS`, String(spec.gtaoDirections)],
    [`POST_${tag}_GTAO_STEPS`, String(spec.gtaoSteps)],
    [`POST_${tag}_BLOOM_MIPS`, String(spec.bloomMips)],
    [`POST_${tag}_BUDGET_MB`, fmt(spec.transientBudgetMb)],
    [`POST_${tag}_JITTER_FRAMES`, String(cam.jitterFrames)],
    [`POST_${tag}_TAA_ALPHA`, fmt(cam.taaBaseAlpha)],
    [`POST_${tag}_EXTRA_MB`, fmt(cam.extraBudgetMb)],
  ];
};

/** Emits canonical Look C/D post-processing & temporal camera defines shared across Godot and Unity adapters. */
export const postDefines = (engine: 'godot' | 'unity'): string =>
  shaderDefines(engine, [
    ['POST_CONTRACT_VERSION', String(POST_CONTRACT_VERSION)],
    ['TEMPORAL_CAMERA_CONTRACT_VERSION', String(TEMPORAL_CAMERA_CONTRACT_VERSION)],
    ['AUTO_EXPOSURE_MIN_EV', fmt(DEFAULT_AUTO_EXPOSURE.minEv)],
    ['AUTO_EXPOSURE_MAX_EV', fmt(DEFAULT_AUTO_EXPOSURE.maxEv)],
    ['AUTO_EXPOSURE_KEY_VALUE', fmt(DEFAULT_AUTO_EXPOSURE.keyValue)],
    ['AUTO_EXPOSURE_BRIGHT_SPEED', fmt(DEFAULT_AUTO_EXPOSURE.adaptBrightSpeed)],
    ['AUTO_EXPOSURE_DARK_SPEED', fmt(DEFAULT_AUTO_EXPOSURE.adaptDarkSpeed)],
    ...(['balanced', 'high', 'ultra'] as const).flatMap((tier) =>
      tierEntries(tier, POST_QUALITY_TIERS[tier], TEMPORAL_CAMERA_TIERS[tier]),
    ),
  ]);
