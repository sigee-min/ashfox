import {
  POST_CONTRACT_VERSION,
  POST_QUALITY_TIERS,
  type PostTierSpec,
} from '../../../library/sdk/spec/post';
import type { LookQualityTier } from '../../../library/sdk/spec/look';
import { shaderDefines } from './shaderDefines';

const fmt = (value: number): string => (Number.isInteger(value) ? `${value}.0` : String(value));

const tierEntries = (tier: LookQualityTier, spec: PostTierSpec): [string, string][] => {
  const tag = tier.toUpperCase();
  return [
    [`POST_${tag}_SSR_STEPS`, String(spec.ssrSteps)],
    [`POST_${tag}_GTAO_DIRS`, String(spec.gtaoDirections)],
    [`POST_${tag}_GTAO_STEPS`, String(spec.gtaoSteps)],
    [`POST_${tag}_BLOOM_MIPS`, String(spec.bloomMips)],
    [`POST_${tag}_BUDGET_MB`, fmt(spec.transientBudgetMb)],
  ];
};

/** Emits canonical Look C post-processing defines shared across Godot and Unity adapters. */
export const postDefines = (engine: 'godot' | 'unity'): string =>
  shaderDefines(engine, [
    ['POST_CONTRACT_VERSION', String(POST_CONTRACT_VERSION)],
    ...(['balanced', 'high', 'ultra'] as const).flatMap((tier) =>
      tierEntries(tier, POST_QUALITY_TIERS[tier]),
    ),
  ]);
