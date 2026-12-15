import { MODERN_REGIME } from './regime';
import type { Growth } from '../growth';
import { zoneItems } from '../dressing/selection';

import { streetZone } from '../../../../../../packages/library/sdk/language/world';
import type {
  CivilRegime,
  WorldCompiledLane,
  WorldCompiledParcel,
  WorldCompiledPlacement,
  WorldCompiledSettlement,
} from '../contract';
import {
  type TreeSpeciesMeta,
  resolveTreeAsset,
  type StreetOrCourtyardSpeciesId,
  type TreeSpeciesId,
} from '../treeCatalog';
import { hash2d, type PlannedVillage, type StreetEdge, type Xz } from './contract';
import { laneLength } from './laneLength';
import { plazaRing } from './plazaRing';
import { placeTree, type DressingCtx } from './propSite';
import { plantedYards } from '../../../../../library/sdk/language/world';
import { siteProfile } from './roles';
import { villageYards, parcelMapFor, treeSpots, type BuildingYard } from './yardAnchors';

/** The three settlement space kinds governed by the village tree density contract. */
export type VillageTreeSpaceKind = 'plaza' | 'alley' | 'yard';

interface VillageTreeDensityRule {
  readonly minCount: number;
  readonly maxCount: number;
  /** Target canopy coverage ratio `[min, max]` of the space area, in `0..1`. */
  readonly canopyCoverage: readonly [number, number];
}

const rule = (
  minCount: number,
  maxCount: number,
  minCov: number,
  maxCov: number,
): VillageTreeDensityRule =>
  Object.freeze({ minCount, maxCount, canopyCoverage: Object.freeze([minCov, maxCov] as const) });

/** Single frozen authority for village tree counts and canopy coverage per regime and space. */
export const VILLAGE_TREE_DENSITY: Readonly<
  Record<CivilRegime, Readonly<Record<VillageTreeSpaceKind, VillageTreeDensityRule>>>
> = Object.freeze({
  rural: Object.freeze({
    plaza: rule(1, 3, 0.05, 0.65),
    alley: rule(0, 2, 0, 0.35),
    yard: rule(0, 18, 0, 0.65),
  }),
  medieval_town: Object.freeze({
    plaza: rule(1, 3, 0.05, 0.6),
    alley: rule(0, 2, 0, 0.3),
    yard: rule(1, 24, 0.02, 0.65),
  }),
  castle_citadel: Object.freeze({
    plaza: rule(1, 2, 0.05, 0.6),
    alley: rule(0, 2, 0, 0.3),
    yard: rule(0, 12, 0, 0.55),
  }),
  [MODERN_REGIME]: Object.freeze({
    plaza: rule(1, 4, 0.04, 0.65),
    alley: rule(0, 4, 0, 0.35),
    yard: rule(0, 0, 0, 0),
  }),
});

/** Minimum clear width (metres) an alley must have before hosting a widened-bay tree. */
const ALLEY_MIN_CLEAR_WIDTH_M = 2.5;
const ALLEY_RANKS: ReadonlySet<string> = new Set(['alley', 'stepped_alley', 'secondary']);

type Pool = readonly TreeSpeciesMeta[];

export interface VillageTreeSite {
  readonly id: string;
  readonly space: VillageTreeSpaceKind;
  readonly asset: StreetOrCourtyardSpeciesId;
  readonly zone: 'ground' | 'paved';
  readonly optional?: true;
  readonly spots: Iterable<Xz>;
}

/** Classifies a village tree prop id into its density-table space, or `null` for orchards/arterials. */
export const villageTreeSpaceOf = (propId: string): VillageTreeSpaceKind | null => {
  const [kind, space, index] = propId.split('_', 3);
  if (kind !== 'tree') return null;
  if (space === 'plaza') return space;
  if (index !== undefined && (space === 'alley' || space === 'yard')) return space;
  return null;
};

/** Nominal canopy footprint area (m²) from the species minimum spread. */
export const treeCanopyAreaM2 = (growth: Growth, asset: string): number => {
  const id = resolveTreeAsset(growth, asset);
  if (!id) return 0;
  const { tier, minSpreadM } = growth.species[id]!;
  // Street crowns occupy a compact square voxel footprint; courtyard crowns are radial.
  return tier === streetZone ? minSpreadM ** 2 : Math.PI * (minSpreadM / 2) ** 2;
};

/** Plaza + perimeter ring area (m²) for canopy coverage calculation. */
export const plazaAreaM2 = (plazaRadius: number): number => {
  const r = Math.max(1, plazaRadius + 2);
  return Math.PI * r * r;
};

/** Total area (m²) of eligible alley/secondary lanes with clear width >= 2.5 m. */
export const alleyAreaM2 = (
  lanes: readonly Pick<WorldCompiledLane, 'targetAlias' | 'rank' | 'width' | 'points'>[],
): number =>
  lanes.reduce((sum, lane) => {
    if (lane.targetAlias !== undefined || lane.width < ALLEY_MIN_CLEAR_WIDTH_M) return sum;
    if (!lane.rank || !ALLEY_RANKS.has(lane.rank)) return sum;
    return sum + laneLength(lane.points) * lane.width;
  }, 0);

const yardOpenAreaForPlacement = (
  placement: Pick<WorldCompiledPlacement, 'building' | 'footprint'>,
  parcel: Pick<WorldCompiledParcel, 'width' | 'depth'> | undefined,
): number => {
  const prof = siteProfile(placement.building);
  if (!plantedYards.has(prof.yard)) return 0;
  const lotW = parcel ? parcel.width : placement.footprint[0] + prof.side_yard_m * 2;
  const lotD = parcel ? parcel.depth : placement.footprint[1] + prof.back_yard_m;
  return Math.max(0, lotW * lotD - placement.footprint[0] * placement.footprint[1]);
};

/** Total open yard area (m²) across a compiled settlement's eligible yards. */
export const settlementYardAreaM2 = (
  settlement: Pick<WorldCompiledSettlement, 'placements' | 'village'>,
): number => {
  const parcels = parcelMapFor(settlement.village?.parcels ?? []);
  return settlement.placements.reduce(
    (sum, p) => sum + yardOpenAreaForPlacement(p, parcels.get(p.parcelId ?? '')),
    0,
  );
};

const ROOMY_YARD_MIN_M2 = 30;

const yardTreeCountForArea = (openAreaM2: number): number => {
  if (openAreaM2 <= 0) return 0;
  return openAreaM2 < 95 ? 1 : openAreaM2 < 165 ? 2 : 3;
};

const biomeWeightForElevation = (id: TreeSpeciesMeta, elevation: number): number => {
  const w = id.biomeWeights;
  if (elevation >= 45) return (w.alpine_rock ?? 0) + (w.temperate_forest ?? 0) + 0.25;
  return (w.temperate_grass ?? 0) + (w.temperate_forest ?? 0) + 0.25;
};

const pickSpecies = (
  pool: readonly TreeSpeciesMeta[],
  elevation: number,
  available: readonly TreeSpeciesId[] | undefined,
  roll: number,
): StreetOrCourtyardSpeciesId => {
  const candidates = available
    ? pool.filter((id) => available.some((candidate) => candidate === id.speciesId))
    : pool;
  if (candidates.length === 0) return pool[0]!.speciesId;
  const weights = candidates.map((id) => biomeWeightForElevation(id, elevation));
  const total = weights.reduce((a, b) => a + b, 0);
  let acc = Math.min(Math.max(roll, 0), 1 - Number.EPSILON) * total;
  for (let i = 0; i < candidates.length; i += 1) {
    if (acc < weights[i]!) return candidates[i]!.speciesId;
    acc -= weights[i]!;
  }
  return candidates[candidates.length - 1]!.speciesId;
};

const buildPlazaSite = (
  plan: PlannedVillage,
  pool: Pool,
  seed: number,
  index: number,
  available?: readonly TreeSpeciesId[],
): VillageTreeSite => {
  const r = plan.plazaRadius;
  const [px, pz] = plan.plazaCenter;
  const roll = hash2d(px + index * 7, pz - index * 11, seed + 577);
  const asset = pickSpecies(pool, plan.plazaElevation, available, roll);
  const radii = index === 0 ? [r - 1, r, r + 1] : [r + 0.5, r + 1.5, r + 2.5, r - 0.5];
  const slotOrder = index === 0 ? [0.5, 1.5, 2.5, 3.5] : [index + 0.5, index, index + 2];
  const spots = slotOrder.flatMap((s) => plazaRing(plan, s, 4, radii, (at) => at));
  return {
    id: index === 0 ? 'tree_plaza' : `tree_plaza_${index + 1}`,
    space: 'plaza',
    asset,
    zone: 'paved',
    ...(index > 0 ? { optional: true as const } : {}),
    spots,
  };
};

const planPlazaSites = (
  plan: PlannedVillage,
  pool: Pool,
  seed: number,
  available?: readonly TreeSpeciesId[],
): readonly VillageTreeSite[] => {
  const max = VILLAGE_TREE_DENSITY[plan.regime].plaza.maxCount;
  return Array.from({ length: max }, (_, i) => buildPlazaSite(plan, pool, seed, i, available));
};

const edgeSampleAt = (
  edge: StreetEdge,
  fraction: number,
): { readonly at: Xz; readonly dir: Xz } | null => {
  let total = 0;
  for (let i = 1; i < edge.points.length; i += 1) {
    const [a, b] = [edge.points[i - 1]!, edge.points[i]!];
    total += Math.hypot(b[0] - a[0], b[1] - a[1]);
  }
  if (total < 4) return null;
  const target = total * fraction;
  let acc = 0;
  for (let i = 1; i < edge.points.length; i += 1) {
    const [a, b] = [edge.points[i - 1]!, edge.points[i]!];
    const len = Math.hypot(b[0] - a[0], b[1] - a[1]);
    if (len < 1e-4) continue;
    if (acc + len >= target) {
      const t = (target - acc) / len;
      return {
        at: [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t],
        dir: [(b[0] - a[0]) / len, (b[1] - a[1]) / len],
      };
    }
    acc += len;
  }
  return null;
};

const alleyBaySpots = (edge: StreetEdge, seed: number): readonly Xz[] => {
  const [x0, z0] = edge.points[0]!;
  const firstSide: 1 | -1 = hash2d(x0, z0, seed + 613) < 0.5 ? 1 : -1;
  const spots: Xz[] = [];
  for (const frac of [0.5, 0.35, 0.65]) {
    const sample = edgeSampleAt(edge, frac);
    if (!sample) continue;
    const [px, pz] = [-sample.dir[1], sample.dir[0]];
    for (const side of [firstSide, (firstSide * -1) as 1 | -1]) {
      for (const pad of [1.4, 2.0, 2.6]) {
        const off = (edge.width * 0.5 + pad) * side;
        spots.push([sample.at[0] + px * off, sample.at[1] + pz * off]);
      }
    }
  }
  return spots;
};

const planAlleySites = (
  plan: PlannedVillage,
  pool: Pool,
  seed: number,
  available?: readonly TreeSpeciesId[],
): readonly VillageTreeSite[] => {
  const density = VILLAGE_TREE_DENSITY[plan.regime].alley;
  if (density.maxCount <= 0) return [];
  const eligible = plan.streetGraph.edges.filter(
    (e) => ALLEY_RANKS.has(e.rank) && e.width >= ALLEY_MIN_CLEAR_WIDTH_M,
  );
  const sites: VillageTreeSite[] = [];
  eligible.slice(0, density.maxCount).forEach((edge, i) => {
    const spots = alleyBaySpots(edge, seed + i);
    if (spots.length === 0) return;
    const [x0, z0] = edge.points[0]!;
    const asset = pickSpecies(pool, plan.plazaElevation, available, hash2d(x0, z0, seed + 619 + i));
    sites.push({
      id: `tree_alley_${i + 1}`,
      space: 'alley',
      asset,
      zone: 'ground',
      optional: true,
      spots,
    });
  });
  return sites;
};

const sitesForYard = (
  plan: PlannedVillage,
  pool: readonly TreeSpeciesMeta[],
  seed: number,
  available: readonly TreeSpeciesId[] | undefined,
  yard: BuildingYard,
  openAreaM2: number,
): readonly VillageTreeSite[] => {
  const kit = siteProfile(yard.entry.placement.building).yard;

  const target = yardTreeCountForArea(openAreaM2);
  if (target <= 0) return [];
  const spots = treeSpots(yard, target);
  if (!spots) return [];
  const [x, , z] = yard.entry.placement.position;
  return Array.from({ length: target }, (_, k): VillageTreeSite => {
    const roll = hash2d(x + k * 5, z - k * 3, seed + 569);
    const asset = pickSpecies(pool, plan.plazaElevation, available, roll);
    return {
      id: `tree_yard_${yard.entry.placement.alias}_${k + 1}`,
      space: 'yard',
      asset,
      zone: 'ground',
      ...(k > 0 || kit !== 'civic' ? { optional: true as const } : {}),
      spots: spots(k),
    };
  });
};

const planYardSites = (
  plan: PlannedVillage,
  pool: Pool,
  seed: number,
  available: readonly TreeSpeciesId[] | undefined,
  yards: readonly BuildingYard[],
): readonly VillageTreeSite[] => {
  if (VILLAGE_TREE_DENSITY[plan.regime].yard.maxCount <= 0) return [];

  const measured = yards.map((yard, idx) => ({
    yard,
    idx,
    openAreaM2: yardOpenAreaForPlacement(yard.entry.placement, yard.parcel),
  }));
  const ordered = [
    ...measured.filter((m) => m.openAreaM2 >= ROOMY_YARD_MIN_M2),
    ...measured
      .filter((m) => m.openAreaM2 > 0 && m.openAreaM2 < ROOMY_YARD_MIN_M2)
      .sort((a, b) => b.openAreaM2 - a.openAreaM2 || a.idx - b.idx),
  ];
  return ordered.flatMap((m) => sitesForYard(plan, pool, seed, available, m.yard, m.openAreaM2));
};

/**
 * Pure deterministic planner: emits candidate village tree sites for plazas, widened alley bays,
 * and yards according to `VILLAGE_TREE_DENSITY` and regime/biome-appropriate `species records`.
 */
export const planVillageTrees = (
  plan: PlannedVillage,
  env: DressingCtx['env'],
  seed: number,
  available?: readonly TreeSpeciesId[],
  yards?: readonly BuildingYard[],
): readonly VillageTreeSite[] => {
  if (plan.dressing === 'low') return [];
  const trees = (zone: 'yard' | 'plaza' | typeof streetZone) =>
    zoneItems({ env, village: plan }, zone)
      .filter((i) => i.at === 'grove')
      .map((i) => env.growth!.species[i.asset]!);
  const plaza = trees('plaza'),
    alley = trees(streetZone),
    yard = trees('yard');
  return [
    ...(plaza.length ? planPlazaSites(plan, plaza, seed, available) : []),
    ...(alley.length ? planAlleySites(plan, alley, seed, available) : []),
    ...(yard.length ? planYardSites(plan, yard, seed, available, yards ?? villageYards(plan)) : []),
  ];
};

const spaceAreaFor = (
  ctx: DressingCtx,
  space: VillageTreeSpaceKind,
  yards?: readonly BuildingYard[],
): number => {
  if (space === 'plaza') return plazaAreaM2(ctx.village.plazaRadius);
  if (space === 'alley') return alleyAreaM2(ctx.lanes);

  return (yards ?? []).reduce(
    (sum, y) => sum + yardOpenAreaForPlacement(y.entry.placement, y.parcel),
    0,
  );
};

const stampOneSite = (ctx: DressingCtx, site: VillageTreeSite): number => {
  const { spots, ...req } = site;
  return placeTree(ctx, req, spots) ? treeCanopyAreaM2(ctx.trees.growth, req.asset) : 0;
};

const densityStep = (
  placed: number,
  canopyArea: number,
  area: number,
  extra: number,
  density: VillageTreeDensityRule,
  targetCov: number,
): 'stop' | 'skip' | 'stamp' => {
  if (placed >= density.maxCount) return 'stop';
  if (placed < density.minCount || area <= 0) return 'stamp';
  const cov = canopyArea / area;
  if (cov < density.canopyCoverage[0]) return 'stamp';
  if (cov >= targetCov) return 'stop';
  return (canopyArea + extra) / area > density.canopyCoverage[1] ? 'skip' : 'stamp';
};

/** Stamps planned sites for one space kind through `propSite.placeTree` within `VILLAGE_TREE_DENSITY`. */
export const stampVillageTrees = (
  ctx: DressingCtx,
  space: VillageTreeSpaceKind,
  sites: readonly VillageTreeSite[],
  yards?: readonly BuildingYard[],
): void => {
  if (ctx.village.dressing === 'low') return;
  const density = VILLAGE_TREE_DENSITY[ctx.village.regime][space];
  const area = spaceAreaFor(ctx, space, yards);
  const [minCov, maxCov] = density.canopyCoverage;
  const targetCov = minCov + (maxCov - minCov) * 0.3;
  let placed = 0;
  let canopyArea = 0;
  const ordered = [
    ...sites.filter((s) => s.space === space && !s.optional),
    ...sites.filter((s) => s.space === space && s.optional),
  ];
  for (const site of ordered) {
    const step = densityStep(
      placed,
      canopyArea,
      area,
      treeCanopyAreaM2(ctx.trees.growth, site.asset),
      density,
      targetCov,
    );
    if (step === 'stop') break;
    if (step === 'skip') continue;
    const added = stampOneSite(ctx, site);
    if (added <= 0) continue;
    placed += 1;
    canopyArea += added;
  }
};
