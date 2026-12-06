import type { WorldDistrictRole, WorldSettlementTier } from '../../../project/world/contract';
import type { CivilRegime } from '../contract';
import type { StreetBlock, StreetGraphPlan } from './contract';
import { DISTRICT_ZONING_PROFILES, SETTLEMENT_TIER_PROFILES } from './profiles';
import { CIVIL_REGIME_PROFILES } from './regime';

const hasDistrict = (
  allowed: readonly WorldDistrictRole[] | undefined,
  role: WorldDistrictRole,
): boolean => !allowed || allowed.includes(role);

const isCitadelCandidate = (
  block: StreetBlock,
  highestProminence: number,
  tier: WorldSettlementTier,
  allowed: readonly WorldDistrictRole[] | undefined,
): boolean =>
  tier !== 'hamlet' &&
  tier !== 'village' &&
  block.kind === 'urban_block' &&
  block.prominence >= highestProminence - 1.5 &&
  hasDistrict(allowed, 'citadel_acropolis');

const pickModernDistrict = (
  block: StreetBlock,
  allowed: readonly WorldDistrictRole[] | undefined,
  civicFallbackId: string | undefined,
): WorldDistrictRole => {
  if ((block.id === civicFallbackId || block.nearPlaza) && hasDistrict(allowed, 'civic_plaza')) {
    return 'civic_plaza';
  }
  if (block.nearAvenue && hasDistrict(allowed, 'market_ward')) return 'market_ward';
  return hasDistrict(allowed, 'artisan_residential') ? 'artisan_residential' : 'market_ward';
};

const pickUrbanBlockDistrict = (
  block: StreetBlock,
  highestProminence: number,
  tier: WorldSettlementTier,
  regime: CivilRegime,
  allowed: readonly WorldDistrictRole[] | undefined,
  civicFallbackId: string | undefined,
): WorldDistrictRole => {
  if (regime === 'modern_urban') return pickModernDistrict(block, allowed, civicFallbackId);
  if (block.outsideGate) {
    return hasDistrict(allowed, 'outskirts_farmland') ? 'outskirts_farmland' : 'rural_homestead';
  }
  if (block.nearWater && hasDistrict(allowed, 'harbor_quay')) return 'harbor_quay';
  if (isCitadelCandidate(block, highestProminence, tier, allowed)) return 'citadel_acropolis';
  if (
    block.kind === 'urban_block' &&
    block.id === civicFallbackId &&
    hasDistrict(allowed, 'civic_plaza')
  ) {
    return 'civic_plaza';
  }
  if (block.nearAvenue && hasDistrict(allowed, 'market_ward')) return 'market_ward';
  const isRural = tier === 'hamlet' || (tier === 'village' && block.kind !== 'urban_block');
  const fallback = isRural ? 'rural_homestead' : 'artisan_residential';
  return hasDistrict(allowed, fallback) ? fallback : 'market_ward';
};

const computeBlockFloorHint = (
  role: WorldDistrictRole,
  tier: WorldSettlementTier,
  regime: CivilRegime,
  prominence: number,
  maxProminence: number,
): number => {
  const regimeMax = CIVIL_REGIME_PROFILES[regime].maxFloors;
  if (regime === 'modern_urban') {
    if (role === 'civic_plaza' || role === 'citadel_acropolis') return Math.min(regimeMax, 14);
    if (role === 'market_ward') return Math.min(regimeMax, 8);
    return Math.min(regimeMax, 5);
  }
  const tierMax = Math.min(regimeMax, SETTLEMENT_TIER_PROFILES[tier].maxFloors);
  const prof = DISTRICT_ZONING_PROFILES[role];
  const rel = maxProminence > 0.5 ? Math.max(0, prominence / maxProminence) : 0.4;
  const raw = Math.round(prof.minFloors + (prof.maxFloors - prof.minFloors) * rel);
  return Math.max(1, Math.min(tierMax, raw));
};

/** Assigns declarative multi-district roles and rising skyline floor hints across street blocks. */
export const assignDistrictZoning = (
  graph: StreetGraphPlan,
  tier: WorldSettlementTier,
  regime: CivilRegime,
  allowed?: readonly WorldDistrictRole[],
): {
  readonly blocks: readonly StreetBlock[];
  readonly floorHints: ReadonlyMap<string, number>;
} => {
  const urbanBlocks = graph.blocks.filter((b) => !b.outsideGate && b.kind === 'urban_block');
  const maxProminence = urbanBlocks.reduce((m, b) => Math.max(m, b.prominence), -Infinity);
  const hasCivic =
    (regime === 'modern_urban' || (tier !== 'hamlet' && tier !== 'village')) &&
    hasDistrict(allowed, 'civic_plaza');
  const civicBlockId = hasCivic
    ? (urbanBlocks.find((b) => b.nearPlaza && !isCitadelCandidate(b, maxProminence, tier, allowed))
        ?.id ??
      urbanBlocks.find((b) => !isCitadelCandidate(b, maxProminence, tier, allowed) && b.nearAvenue)
        ?.id ??
      urbanBlocks.find((b) => !isCitadelCandidate(b, maxProminence, tier, allowed))?.id)
    : undefined;
  const floorHints = new Map<string, number>();
  const zoned = graph.blocks.map((block) => {
    const role = pickUrbanBlockDistrict(block, maxProminence, tier, regime, allowed, civicBlockId);
    floorHints.set(
      block.id,
      computeBlockFloorHint(role, tier, regime, block.prominence, maxProminence),
    );
    return { ...block, districtRole: role };
  });
  return { blocks: zoned, floorHints };
};
