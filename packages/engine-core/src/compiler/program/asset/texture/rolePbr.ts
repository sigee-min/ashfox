import type { ChartPbrSettings } from './pbr';

import {
  MATERIAL_ROLES,
  materialTokens,
} from '../../../../../../library/sdk/content/materialRoles';
/**
 * Infer role-aware default PBR properties when neither the texture header nor
 * the individual chart explicitly sets material PBR overrides.
 */
export const resolveRolePbrDefaults = (
  chartId: string,
  layout: 'box' | 'flat',
  baseDefaults: ChartPbrSettings,
  hasExplicitHeader: boolean,
): ChartPbrSettings => {
  if (hasExplicitHeader) return baseDefaults;
  const tokens = materialTokens(chartId);
  const rule = MATERIAL_ROLES.find(
    (entry) => (layout === 'box' || entry.flat) && entry.tokens.some((token) => tokens.has(token)),
  );
  if (!rule) return baseDefaults;
  return {
    ...baseDefaults,
    roughness: rule.roughness,
    metallic: rule.metallic,
    roughnessVariation: rule.roughnessVariation,
    ...(rule.autoMetallic ? { autoMetallic: true } : {}),
    ...(rule.normalStrength !== undefined || baseDefaults.normalStrength !== undefined
      ? { normalStrength: baseDefaults.normalStrength ?? rule.normalStrength }
      : {}),
  };
};
