import type { Growth } from '../../compiler/world/growth';
import type { WorldCompiledSettlement, WorldProduct } from '../../compiler/world/contract';
import { distToPolyline2d } from '../../compiler/world/landUse';
import { getRoadTunnelFloorSampler } from '../../compiler/world/tunnelRoute';
import {
  alleyAreaM2,
  plazaAreaM2,
  settlementYardAreaM2,
  treeCanopyAreaM2,
  villageTreeSpaceOf,
  type VillageTreeSpaceKind,
} from '../../compiler/world/village/villageTrees';
import {
  createPlacementBlockerQuery,
  isWaterCell,
  navSurfaceY,
  worldGridIndex,
} from '../../compiler/world/walkability';

export type CivilAuditGateId =
  | 'civil_1m_walkability'
  | 'zero_orphan_bridge'
  | 'zero_flooded_civil'
  | 'zero_era_contamination'
  | 'village_tree_density';

interface CivilAuditGateResult {
  readonly id: CivilAuditGateId;
  readonly passed: boolean;
  readonly message: string;
  readonly targets: readonly string[];
}

/** A fountain, street trees, and `modern` catalog props suit `paved` settlements. */
const suitsModernEra = (
  product: WorldProduct,
  p: { readonly asset: string; readonly kind: string },
): boolean =>
  p.kind === 'fountain' || p.kind === 'tree' || product.fixtures[p.asset]?.modern === true;

const MAX_1M_STEP_DELTA = 1.05;

/** Shared immutable spatial queries for the road-slope and civil walkability gates. */
interface CivilPathQueries {
  readonly sampleTunnel: ReturnType<typeof getRoadTunnelFloorSampler>;
  readonly hasFootprint: ReturnType<typeof createPlacementBlockerQuery>;
}

export const createCivilPathQueries = (product: WorldProduct): CivilPathQueries => ({
  sampleTunnel: getRoadTunnelFloorSampler(product.caves),
  hasFootprint: createPlacementBlockerQuery(product.settlements, 0.25),
});

const isInsideStairZone = (s: WorldCompiledSettlement, x: number, z: number): boolean =>
  (s.village?.staircases ?? []).some((st) => {
    const minX = Math.min(st.start[0], st.end[0]) - st.width;
    const maxX = Math.max(st.start[0], st.end[0]) + st.width;
    const minZ = Math.min(st.start[2], st.end[2]) - st.width;
    const maxZ = Math.max(st.start[2], st.end[2]) + st.width;
    return x >= minX && x <= maxX && z >= minZ && z <= maxZ;
  });

const checkPolylineWalkSteps = (
  product: WorldProduct,
  label: string,
  pts: readonly (readonly [number, number, number])[],
  queries: CivilPathQueries,
  stairCheck?: WorldCompiledSettlement,
  bad: string[] = [],
): void => {
  for (let i = 1; i < pts.length; i += 1) {
    const a = pts[i - 1]!;
    const b = pts[i]!;
    const ds = Math.hypot(b[0] - a[0], b[2] - a[2]);
    if (ds < 0.25) continue;
    const steps = Math.max(1, Math.ceil(ds));
    let prevY = queries.sampleTunnel(a[0], a[2]) ?? navSurfaceY(product, a[0], a[2]);
    for (let k = 1; k <= steps; k += 1) {
      const t = k / steps;
      const sx = a[0] + (b[0] - a[0]) * t;
      const sz = a[2] + (b[2] - a[2]) * t;
      const y = queries.sampleTunnel(sx, sz) ?? navSurfaceY(product, sx, sz);
      if (
        Math.abs(y - prevY) > MAX_1M_STEP_DELTA &&
        !(stairCheck && isInsideStairZone(stairCheck, sx, sz))
      ) {
        bad.push(`${label}:step_${i}`);
        break;
      }
      if (queries.hasFootprint(sx, sz, stairCheck)) {
        bad.push(`${label}:collision_${i}`);
        break;
      }
      prevY = y;
    }
  }
};

/** Hard gate: 1m maximum vertical step height & zero building collisions along roads and streets. */
const checkCivilWalkability = (
  product: WorldProduct,
  queries: CivilPathQueries,
): CivilAuditGateResult => {
  const bad: string[] = [];
  for (const r of product.roads) {
    if (r.routeKind === 'ferry') continue;
    checkPolylineWalkSteps(product, `road:${r.name}`, r.points, queries, undefined, bad);
  }
  for (const s of product.settlements) {
    for (const lane of s.village?.lanes ?? []) {
      checkPolylineWalkSteps(product, `${s.name}:${lane.id}`, lane.points, queries, s, bad);
    }
  }
  const unique = [...new Set(bad)].slice(0, 12);
  return {
    id: 'civil_1m_walkability',
    passed: unique.length === 0,
    message:
      unique.length === 0
        ? 'All roads, bridge approaches, and streets satisfy 1m step walkability with zero collisions.'
        : `Detected ${unique.length} civil walkability/collision violation(s): ${unique.join(', ')}.`,
    targets: unique,
  };
};

/** Hard gate: zero orphan bridges (every bridge deck sits directly on its target road). */
const checkOrphanBridges = (product: WorldProduct): CivilAuditGateResult => {
  const roadMap = new Map(product.roads.map((r) => [r.name, r]));
  const bad: string[] = [];
  for (const b of product.bridges) {
    const r = roadMap.get(b.roadName);
    if (
      !r ||
      distToPolyline2d(b.position[0], b.position[2], r.points) > Math.max(2.5, b.width * 0.6)
    ) {
      bad.push(b.name);
    }
  }
  return {
    id: 'zero_orphan_bridge',
    passed: bad.length === 0,
    message:
      bad.length === 0
        ? `All ${product.bridges.length} bridge(s) lie flush along their assigned roads.`
        : `Detected ${bad.length} orphan bridge(s): ${bad.join(', ')}.`,
    targets: bad,
  };
};

const checkSettlementFlood = (
  s: WorldCompiledSettlement,
  isWet: (x: number, z: number) => boolean,
  bad: string[],
): void => {
  const [px, pz] = s.village?.plazaCenter ?? s.at;
  if (isWet(px, pz)) bad.push(`${s.name}:plaza`);
  for (const p of s.placements) {
    if (isWet(p.position[0], p.position[2])) bad.push(`${s.name}.${p.alias}`);
  }
};

const checkFloodedCivilSurfaces = (product: WorldProduct): CivilAuditGateResult => {
  const hf = product.heightfield;
  const bad: string[] = [];
  const isWet = (x: number, z: number): boolean =>
    isWaterCell(hf.heights, hf.waterLevel, hf.seaLevel, worldGridIndex(hf, x, z));
  for (const s of product.settlements) checkSettlementFlood(s, isWet, bad);
  for (const b of product.bridges) {
    for (const sign of [-1, 1] as const) {
      const ex = b.position[0] + sign * b.direction[0] * (b.span * 0.5 + 1.0);
      const ez = b.position[2] + sign * b.direction[1] * (b.span * 0.5 + 1.0);
      if (isWet(ex, ez)) bad.push(`${b.name}:abutment`);
    }
  }
  return {
    id: 'zero_flooded_civil',
    passed: bad.length === 0,
    message:
      bad.length === 0
        ? 'All settlement plazas, dry structures, and bridge abutments sit cleanly above floodwater.'
        : `Detected ${bad.length} flooded civil feature(s): ${bad.join(', ')}.`,
    targets: bad,
  };
};

const checkModernEraVillage = (
  product: WorldProduct,
  s: WorldCompiledSettlement,
  bad: string[],
): void => {
  const v = s.village!;
  if ((v.farmPlots?.length ?? 0) > 0) bad.push(`${s.name}:farmPlots`);
  if (!v.props.every((p) => suitsModernEra(product, p))) bad.push(`${s.name}:medieval_props`);
};

const checkEraPurity = (product: WorldProduct): CivilAuditGateResult => {
  const bad: string[] = [];
  for (const s of product.settlements) {
    const v = s.village;
    if (!v) continue;
    if (s.theme?.features.dense_sites) {
      checkModernEraVillage(product, s, bad);
    } else if (s.theme?.features.terraces) {
      const hasFort = (v.fortification?.wallSegments.length ?? 0) > 0;
      if (!hasFort) bad.push(`${s.name}:unfortified_citadel`);
    }
  }
  return {
    id: 'zero_era_contamination',
    passed: bad.length === 0,
    message:
      bad.length === 0
        ? 'All settlements strictly obey their SettlementTheme architectural & prop rules.'
        : `Detected ${bad.length} era contamination violation(s): ${bad.join(', ')}.`,
    targets: bad,
  };
};

const TREE_SPACES: readonly VillageTreeSpaceKind[] = ['plaza', 'alley', 'yard'];

const tallySettlementTrees = (
  growth: Growth,
  props: readonly { readonly id: string; readonly kind: string; readonly asset: string }[],
): {
  readonly counts: Record<VillageTreeSpaceKind, number>;
  readonly canopies: Record<VillageTreeSpaceKind, number>;
} => {
  const counts: Record<VillageTreeSpaceKind, number> = { plaza: 0, alley: 0, yard: 0 };
  const canopies: Record<VillageTreeSpaceKind, number> = { plaza: 0, alley: 0, yard: 0 };
  for (const prop of props) {
    if (prop.kind !== 'tree') continue;
    const space = villageTreeSpaceOf(prop.id);
    if (!space) continue;
    counts[space] += 1;
    canopies[space] += treeCanopyAreaM2(growth, prop.asset);
  }
  return { counts, canopies };
};

const isCoverageOutOfBounds = (
  coverage: number,
  count: number,
  rule: {
    readonly counts: readonly [number, number];
    readonly coverage: readonly [number, number];
  },
): boolean =>
  coverage < rule.coverage[0] || (coverage > rule.coverage[1] && count > rule.counts[0]);

const checkSettlementTreeDensity = (
  growth: Growth,
  s: WorldCompiledSettlement,
  bad: string[],
): void => {
  const v = s.village;
  if (!v || v.dressing === 'low') return;
  const rules = s.theme ?? v.theme!;
  const { counts, canopies } = tallySettlementTrees(growth, v.props);
  const areas: Record<VillageTreeSpaceKind, number> = {
    plaza: plazaAreaM2(v.plazaRadius),
    alley: alleyAreaM2(v.lanes),
    yard: settlementYardAreaM2(s),
  };
  for (const space of TREE_SPACES) {
    const rule = rules[`${space}_trees`];
    const area = areas[space];
    const coverage = area > 0 ? Math.min(1, canopies[space] / area) : 0;
    if (counts[space] > rule.counts[1]) bad.push(`${s.name}:${space}_count_high`);
    if (area > 0 && counts[space] < rule.counts[0]) bad.push(`${s.name}:${space}_count_low`);
    if (area > 0 && isCoverageOutOfBounds(coverage, counts[space], rule)) {
      bad.push(`${s.name}:${space}_coverage`);
    }
  }
};

/** Hard gate: dressed settlements must satisfy `theme tree density` counts and canopy bounds. */
const checkVillageTreeDensity = (product: WorldProduct): CivilAuditGateResult => {
  const bad: string[] = [];
  for (const s of product.settlements) checkSettlementTreeDensity(product.growth, s, bad);
  return {
    id: 'village_tree_density',
    passed: bad.length === 0,
    message:
      bad.length === 0
        ? 'All dressed settlements satisfy theme tree density counts and canopy coverage.'
        : `Detected ${bad.length} village tree density violation(s): ${bad.join(', ')}.`,
    targets: bad,
  };
};

/** Collects all 5 civil-engineering audit hard gates. */
export const collectCivilAuditGates = (
  product: WorldProduct,
  queries: CivilPathQueries,
): readonly CivilAuditGateResult[] => [
  checkCivilWalkability(product, queries),
  checkOrphanBridges(product),
  checkFloodedCivilSurfaces(product),
  checkEraPurity(product),
  checkVillageTreeDensity(product),
];
