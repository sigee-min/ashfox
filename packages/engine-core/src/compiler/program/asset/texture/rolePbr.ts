import type { GrainMode } from '../../../../model/telemetry';
import type { ChartPbrSettings } from './pbr';

const METAL_ROLE_RE =
  /(?:metal|steel|iron|brass|gold|silver|chrome|bronze|blade|sword|dagger|axe|buckle|rivet|armor|pauldron|stirrup|visor|goggle|barrel|receiver|trim_metal)/i;
const GEM_ROLE_RE = /(?:^|_)(?:eye|eyes|lens|gem|crystal|orb|jewel)(?:s|_|$)/i;
const LEATHER_ROLE_RE =
  /(?:leather|boot|shoe|belt|strap|saddle|pack|bag|quiver|sheath|glove|gauntlet|hoof|paw|nose)/i;
const SKIN_ROLE_RE = /(?:skin|face|cheek|brow|jaw|muzzle|snout|ear_inner)/i;
const FUR_ROLE_RE =
  /(?:fur|coat|pelt|ruff|mane|tail|pelvis|spine|chest|torso|flank|thigh|hock|shin|ear|hair)/i;
const CLOTH_ROLE_RE =
  /(?:cloth|fabric|wool|tunic|cape|cloak|hood|hat|cap|scarf|arm|leg|sleeve|cuff|vest|shirt|skirt)/i;
const WOOD_STONE_ROLE_RE = /(?:wood|plank|bark|haft|handle|stock|stone|brick|rock)/i;

interface RolePbrRule {
  readonly match: (chartId: string, grain: GrainMode) => boolean;
  readonly roughness: number;
  readonly metallic: number;
  readonly roughnessVariation: number;
  readonly normalStrength?: number;
  readonly autoMetallic?: boolean;
}

const BOX_ROLE_RULES: readonly RolePbrRule[] = [
  {
    match: (id, grain) => grain === 'brushed' || METAL_ROLE_RE.test(id),
    roughness: 0.26,
    metallic: 0.88,
    roughnessVariation: 0.1,
    normalStrength: 0.26,
    autoMetallic: true,
  },
  {
    match: (id) => GEM_ROLE_RE.test(id),
    roughness: 0.18,
    metallic: 0.08,
    roughnessVariation: 0.02,
  },
  {
    match: (id) => LEATHER_ROLE_RE.test(id),
    roughness: 0.56,
    metallic: 0.04,
    roughnessVariation: 0.1,
    normalStrength: 0.24,
  },
  {
    match: (id) => SKIN_ROLE_RE.test(id),
    roughness: 0.72,
    metallic: 0.0,
    roughnessVariation: 0.04,
    normalStrength: 0.05,
  },
  {
    match: (id, grain) => grain === 'fur' || FUR_ROLE_RE.test(id),
    roughness: 0.88,
    metallic: 0.0,
    roughnessVariation: 0.08,
    normalStrength: 0.24,
  },
  {
    match: (id, grain) => grain === 'cloth' || CLOTH_ROLE_RE.test(id),
    roughness: 0.84,
    metallic: 0.0,
    roughnessVariation: 0.07,
    normalStrength: 0.22,
  },
  {
    match: (id, grain) => grain === 'wood' || grain === 'clustered' || WOOD_STONE_ROLE_RE.test(id),
    roughness: 0.82,
    metallic: 0.0,
    roughnessVariation: 0.08,
    normalStrength: 0.26,
  },
];

/**
 * Infer role-aware default PBR properties when neither the texture header nor
 * the individual chart explicitly sets material PBR overrides.
 */
export const resolveRolePbrDefaults = (
  chartId: string,
  layout: 'box' | 'flat',
  chartGrain: GrainMode,
  baseDefaults: ChartPbrSettings,
  hasExplicitHeader: boolean,
): ChartPbrSettings => {
  if (hasExplicitHeader) return baseDefaults;
  if (layout === 'flat') {
    return GEM_ROLE_RE.test(chartId)
      ? { ...baseDefaults, roughness: 0.18, metallic: 0.08, roughnessVariation: 0.02 }
      : baseDefaults;
  }
  const rule = BOX_ROLE_RULES.find((entry) => entry.match(chartId, chartGrain));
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
