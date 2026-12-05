import type { WorldCompiledSettlement, WorldNavGraph, WorldProduct } from '../contract';
import { isPointInPlacement, placementCorners } from '../footprint';
import { landUseAt } from '../landUse';
import { sampleVoxelColumnElevation } from '../noise';
import { isPointWalkable, isWaterCell, worldGridIndex } from '../walkability';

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
  while (queue.length > 0) {
    const cur = queue.shift()!;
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
    if (!lane.targetAlias) continue;
    for (let i = 1; i < lane.points.length; i += 1) {
      const a = lane.points[i - 1]!;
      const b = lane.points[i]!;
      const dx = Math.abs(b[0] - a[0]);
      const dz = Math.abs(b[2] - a[2]);
      const gridSteps = Math.max(1, Math.ceil(dx / hf.cellSize) + Math.ceil(dz / hf.cellSize));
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
export const auditVillageSettlements = (
  product: WorldProduct,
): { readonly passed: boolean; readonly issues: readonly string[] } => {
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
