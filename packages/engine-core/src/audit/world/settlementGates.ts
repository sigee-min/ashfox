import type { WorldProduct } from '../../compiler/world/contract';
import {
  auditGatehouseRoadContinuity,
  auditRetainingWallWalkability,
  auditSkylineHierarchy,
  auditStreetFrontageAlignment,
  auditZeroParcelOverlap,
  type SettlementGateAuditResult,
} from '../../compiler/world/village';
import { collectVillageLifeGates, type VillageLifeGateId } from './villageLife';

export type SettlementAuditGateId =
  | 'street_frontage_alignment'
  | 'zero_parcel_overlap'
  | 'gatehouse_road_continuity'
  | 'retaining_wall_step_walkability'
  | 'skyline_hierarchy'
  | VillageLifeGateId;

interface SettlementAuditGateResult {
  readonly id: SettlementAuditGateId;
  readonly passed: boolean;
  readonly message: string;
  readonly targets: readonly string[];
}

const toSettlementGate = (
  id: SettlementAuditGateId,
  res: SettlementGateAuditResult,
  okMsg: string,
  failLabel: string,
): SettlementAuditGateResult => ({
  id,
  passed: res.passed,
  message: res.passed ? okMsg : `${failLabel}: ${res.issues.join(', ')}.`,
  targets: res.issues,
});

/** Collects hard settlement architecture, parcel, gatehouse, walkability, and skyline gates. */
export const collectSettlementHardGates = (
  product: WorldProduct,
): readonly SettlementAuditGateResult[] => [
  toSettlementGate(
    'street_frontage_alignment',
    auditStreetFrontageAlignment(product),
    'All synthesized settlement buildings align cleanly with street frontages.',
    'Street frontage alignment violation(s)',
  ),
  toSettlementGate(
    'zero_parcel_overlap',
    auditZeroParcelOverlap(product),
    'Zero parcel or building footprint overlaps detected.',
    'Parcel/building overlap violation(s)',
  ),
  toSettlementGate(
    'gatehouse_road_continuity',
    auditGatehouseRoadContinuity(product),
    'All fortified gatehouses straddle incoming roads with zero wall collisions.',
    'Gatehouse road continuity issue(s)',
  ),
  toSettlementGate(
    'retaining_wall_step_walkability',
    auditRetainingWallWalkability(product),
    'All stepped streets and masonry retaining walls satisfy walkability checks.',
    'Retaining wall/stepped street issue(s)',
  ),
  toSettlementGate(
    'skyline_hierarchy',
    auditSkylineHierarchy(product),
    'Settlement vertical massing maintains rising skyline pyramid hierarchy.',
    'Skyline hierarchy issue(s)',
  ),
  ...collectVillageLifeGates(product),
];
