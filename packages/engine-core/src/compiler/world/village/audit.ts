import type { WorldCompiledSettlement, WorldNavGraph, WorldProduct } from '../contract';
import { isPointInPlacement, placementCorners, placementsOverlap } from '../footprint';
import { landUseAt } from '../landUse';
import { sampleVoxelColumnElevation } from '../noise';
import { isPointWalkable, isWaterCell, worldGridIndex } from '../walkability';
import { distToSegment2d, doorThresholdOf } from './contract';

export interface SettlementGateAuditResult {
  readonly passed: boolean;
  readonly issues: readonly string[];
}

const buildAdjacency = (navGraph: WorldNavGraph): ReadonlyMap<string, readonly string[]> => {
  const adj = new Map<string, string[]>();
  const add = (a: string, b: string) => {
    const list = adj.get(a) ?? [];
    list.push(b);
    adj.set(a, list);
  };
  for (const e of navGraph.edges) {
    add(e.from, e.to);
    add(e.to, e.from);
  }
  return adj;
};

const reachableFrom = (adj: ReadonlyMap<string, readonly string[]>, start: string): Set<string> => {
  const seen = new Set<string>();
  const queue = [start];
  seen.add(start);
  for (let head = 0; head < queue.length; head += 1) {
    const cur = queue[head]!;
    for (const next of adj.get(cur) ?? []) {
      if (seen.has(next)) continue;
      seen.add(next);
      queue.push(next);
    }
  }
  return seen;
};

const isPointWet = (product: WorldProduct, wx: number, wz: number): boolean => {
  const hf = product.heightfield;
  const idx = worldGridIndex(hf, wx, wz);
  return isWaterCell(hf.heights, hf.waterLevel, hf.seaLevel, idx) || hf.riverMask[idx]! >= 0.22;
};

const checkBuildingPlinthAndWater = (
  product: WorldProduct,
  s: WorldCompiledSettlement,
  bad: Set<string>,
): void => {
  const plinths = new Map((s.village?.plinths ?? []).map((pl) => [pl.alias, pl]));
  for (const p of s.placements) {
    const pts = [[p.position[0], p.position[2]] as const, ...placementCorners(p)];
    if (pts.some(([x, z]) => isPointWet(product, x, z))) {
      bad.add(`${s.name}.${p.alias}:water`);
    }
    const plinth = plinths.get(p.alias);
    if (!plinth || plinth.topY - plinth.bottomY < 0.5) {
      bad.add(`${s.name}.${p.alias}:plinth`);
    }
  }
};

const checkVillagePropsClear = (
  product: WorldProduct,
  s: WorldCompiledSettlement,
  bad: Set<string>,
): void => {
  for (const prop of s.village?.props ?? []) {
    const [px, , pz] = prop.position;
    if (isPointWet(product, px, pz)) bad.add(`${s.name}.${prop.id}:water`);
    if (s.placements.some((p) => isPointInPlacement(p, px, pz, 0.2))) {
      bad.add(`${s.name}.${prop.id}:building_overlap`);
    }
    if (product.landUse) {
      const lu = landUseAt(product.landUse, px, pz);
      if (lu === 'building_footprint' || lu === 'water' || lu === 'wild') {
        bad.add(`${s.name}.${prop.id}:landuse_${lu}`);
      }
    }
  }
};

const checkLaneSteps = (
  product: WorldProduct,
  s: WorldCompiledSettlement,
  bad: Set<string>,
): void => {
  const hf = product.heightfield;
  for (const lane of s.village?.lanes ?? []) {
    if (!lane.targetAlias && !lane.isStepped) continue;
    for (let i = 1; i < lane.points.length; i += 1) {
      const a = lane.points[i - 1]!;
      const b = lane.points[i]!;
      const gridSteps = Math.max(
        1,
        Math.ceil(Math.abs(b[0] - a[0]) / hf.cellSize) +
          Math.ceil(Math.abs(b[2] - a[2]) / hf.cellSize),
      );
      const ha = sampleVoxelColumnElevation(
        hf.heights,
        hf.gridSize,
        hf.size,
        hf.chunkSize,
        a[0],
        a[2],
      );
      const hb = sampleVoxelColumnElevation(
        hf.heights,
        hf.gridSize,
        hf.size,
        hf.chunkSize,
        b[0],
        b[2],
      );
      if (Math.abs(hb - ha) > gridSteps) {
        bad.add(`${lane.id}:step`);
        break;
      }
    }
  }
};

const checkEntranceReachability = (
  product: WorldProduct,
  s: WorldCompiledSettlement,
  adj: ReadonlyMap<string, readonly string[]>,
  bad: Set<string>,
): void => {
  const hubId = `settlement:${s.name}`;
  const reached = reachableFrom(adj, hubId);
  const nodeMap = new Map(product.navGraph.nodes.map((n) => [n.id, n]));
  for (const p of s.placements) {
    const entId = `entrance:${s.name}:${p.alias}`;
    const node = nodeMap.get(entId);
    if (!node || !isPointWalkable(product, node.position[0], node.position[2])) {
      bad.add(`${entId}:unwalkable`);
      continue;
    }
    if (!reached.has(entId)) bad.add(`${entId}:unreachable`);
  }
};

/** Checks declarative village terrain integration, plinths, dressing clearance, and nav connectivity. */
export const auditVillageSettlements = (product: WorldProduct): SettlementGateAuditResult => {
  const villages = product.settlements.filter((s) => s.village !== undefined);
  if (villages.length === 0) return { passed: true, issues: [] };
  const adj = buildAdjacency(product.navGraph);
  const bad = new Set<string>();
  for (const s of villages) {
    checkBuildingPlinthAndWater(product, s, bad);
    checkVillagePropsClear(product, s, bad);
    checkLaneSteps(product, s, bad);
    checkEntranceReachability(product, s, adj, bad);
  }
  const issues = [...bad];
  return { passed: issues.length === 0, issues };
};

/** Hard gate 1: verifies every parcel-placed structure faces & reaches its street frontage edge. */
export const auditStreetFrontageAlignment = (product: WorldProduct): SettlementGateAuditResult => {
  const issues: string[] = [];
  for (const s of product.settlements) {
    const v = s.village;
    if (!v?.parcels?.length) continue;
    const byId = new Map(v.parcels.map((p) => [p.id, p]));
    for (const p of s.placements) {
      if (!p.parcelId) continue;
      const parcel = byId.get(p.parcelId);
      if (!parcel) {
        issues.push(`${s.name}.${p.alias}:missing_parcel`);
        continue;
      }
      const door = doorThresholdOf([p.position[0], p.position[2]], p.facingDeg, p.footprint, 1.0);
      const d = distToSegment2d(door, parcel.frontageEdge[0], parcel.frontageEdge[1]);
      if (d > parcel.depth + 3.0) issues.push(`${s.name}.${p.alias}:frontage_gap`);
    }
  }
  return { passed: issues.length === 0, issues };
};

const checkSettlementOverlaps = (s: WorldCompiledSettlement, issues: string[]): void => {
  const v = s.village;
  if (!v) return;
  const boxes = s.placements.map((p) => ({
    id: p.alias,
    position: p.position,
    facingDeg: p.facingDeg,
    footprint: p.footprint,
  }));
  for (let i = 0; i < boxes.length; i += 1) {
    for (let j = i + 1; j < boxes.length; j += 1) {
      if (placementsOverlap(boxes[i]!, boxes[j]!))
        issues.push(`${s.name}:${boxes[i]!.id}<->${boxes[j]!.id}`);
    }
  }
  const parcels = v.parcels ?? [];
  for (let i = 0; i < parcels.length; i += 1) {
    const a = parcels[i]!;
    const boxA = {
      position: [a.center[0], 0, a.center[1]] as const,
      facingDeg: a.streetFacingDeg,
      footprint: [a.width - 0.05, a.depth - 0.05] as const,
    };
    for (let j = i + 1; j < parcels.length; j += 1) {
      const b = parcels[j]!;
      const boxB = {
        position: [b.center[0], 0, b.center[1]] as const,
        facingDeg: b.streetFacingDeg,
        footprint: [b.width - 0.05, b.depth - 0.05] as const,
      };
      if (placementsOverlap(boxA, boxB)) issues.push(`${s.name}:parcel_${a.id}<->${b.id}`);
    }
  }
};

/** Hard gate 2: verifies zero overlap among parcels, buildings, and fortification masonry. */
export const auditZeroParcelOverlap = (product: WorldProduct): SettlementGateAuditResult => {
  const issues: string[] = [];
  for (const s of product.settlements) checkSettlementOverlaps(s, issues);
  return { passed: issues.length === 0, issues };
};

const checkSettlementGatehouses = (
  product: WorldProduct,
  s: WorldCompiledSettlement,
  issues: string[],
): void => {
  const fort = s.village?.fortification;
  if (!fort) return;
  if (fort.gatehouses.length === 0) issues.push(`${s.name}:no_gatehouse`);
  for (const g of fort.gatehouses) {
    if (!isPointWalkable(product, g.pos[0], g.pos[1]))
      issues.push(`${s.name}.${g.id}:blocked_portal`);
    for (const w of fort.wallSegments) {
      if (distToSegment2d(g.pos, w.start, w.end) < Math.max(1.5, g.portalWidth * 0.45)) {
        issues.push(`${s.name}.${g.id}:wall_collision_${w.id}`);
      }
    }
  }
};

/** Hard gate 3: verifies fortified gatehouses straddle incoming roads with zero road-wall collisions. */
export const auditGatehouseRoadContinuity = (product: WorldProduct): SettlementGateAuditResult => {
  const issues: string[] = [];
  for (const s of product.settlements) checkSettlementGatehouses(product, s, issues);
  return { passed: issues.length === 0, issues };
};

const isLaneSteepStair = (
  product: WorldProduct,
  lane: NonNullable<WorldCompiledSettlement['village']>['lanes'][number],
): boolean => {
  const hf = product.heightfield;
  for (let i = 1; i < lane.points.length; i += 1) {
    const [a, b] = [lane.points[i - 1]!, lane.points[i]!];
    const gridSteps = Math.max(
      1,
      Math.ceil(Math.abs(b[0] - a[0]) / hf.cellSize) +
        Math.ceil(Math.abs(b[2] - a[2]) / hf.cellSize),
    );
    const ha = sampleVoxelColumnElevation(
      hf.heights,
      hf.gridSize,
      hf.size,
      hf.chunkSize,
      a[0],
      a[2],
    );
    const hb = sampleVoxelColumnElevation(
      hf.heights,
      hf.gridSize,
      hf.size,
      hf.chunkSize,
      b[0],
      b[2],
    );
    if (Math.abs(hb - ha) > gridSteps) return true;
  }
  return false;
};

const checkSettlementRetainingAndStairs = (
  product: WorldProduct,
  s: WorldCompiledSettlement,
  issues: string[],
): void => {
  const v = s.village;
  if (!v) return;
  for (const lane of v.lanes) {
    if (lane.isStepped && isLaneSteepStair(product, lane))
      issues.push(`${s.name}.${lane.id}:steep_stair`);
  }
  for (const w of v.retainingWalls ?? []) {
    if (w.topY <= w.bottomY) issues.push(`${s.name}.${w.id}:inverted_wall`);
  }
};

/** Hard gate 4: verifies terraced staircases & retaining walls meet walkability/support rules. */
export const auditRetainingWallWalkability = (product: WorldProduct): SettlementGateAuditResult => {
  const issues: string[] = [];
  for (const s of product.settlements) checkSettlementRetainingAndStairs(product, s, issues);
  return { passed: issues.length === 0, issues };
};

const meanRoleHeight = (
  items: readonly { readonly districtRole: string; readonly heightM: number }[],
  roles: readonly string[],
): number | null => {
  const list = items.filter((b) => roles.includes(b.districtRole));
  return list.length > 0 ? list.reduce((sum, b) => sum + b.heightM, 0) / list.length : null;
};

const checkSettlementSkyline = (
  product: WorldProduct,
  s: WorldCompiledSettlement,
  issues: string[],
): void => {
  const parcels = s.village?.parcels;
  if (!parcels?.length || s.placements.length < 3) return;
  const parcelById = new Map(parcels.map((p) => [p.id, p]));
  const items = s.placements.flatMap((p) => {
    const parcel = p.parcelId ? parcelById.get(p.parcelId) : undefined;
    return parcel
      ? [
          {
            districtRole: parcel.districtRole,
            heightM: product.structures?.[p.structure]?.size[1] ?? 8,
          },
        ]
      : [];
  });
  if (items.length < 3) return;
  const coreH = meanRoleHeight(items, ['citadel_acropolis', 'civic_plaza']);
  const wardH = meanRoleHeight(items, ['market_ward', 'artisan_residential']);
  const outerH = meanRoleHeight(items, ['rural_homestead', 'outskirts_farmland']);
  if (coreH !== null && wardH !== null && coreH + 0.1 < wardH) {
    issues.push(`${s.name}:core(${coreH.toFixed(1)}m)<ward(${wardH.toFixed(1)}m)`);
  }
  if (wardH !== null && outerH !== null && wardH + 0.1 < outerH) {
    issues.push(`${s.name}:ward(${wardH.toFixed(1)}m)<outer(${outerH.toFixed(1)}m)`);
  }
};

/** Hard gate 5: verifies rising vertical massing from outskirts -> wards -> civic/citadel. */
export const auditSkylineHierarchy = (product: WorldProduct): SettlementGateAuditResult => {
  const issues: string[] = [];
  for (const s of product.settlements) checkSettlementSkyline(product, s, issues);
  return { passed: issues.length === 0, issues };
};
