import type {
  CivilRegime,
  WorldCompiledLane,
  WorldCompiledParcel,
  WorldCompiledPlacement,
  WorldCompiledSettlement,
} from '../contract';
import { TREE_SPECIES_META, resolveTreeAsset, type TreeSpeciesId } from '../treeCatalog';
import { hash2d, type PlannedVillage, type StreetEdge, type Xz } from './contract';
import { placeTree, type DressingCtx } from './propSite';
import { buildingRoleProfile, type YardKit } from './roles';
import { buildingYard, treeSpots, type BuildingYard } from './yardAnchors';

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
  modern_urban: Object.freeze({
    plaza: rule(1, 4, 0.04, 0.65),
    alley: rule(0, 4, 0, 0.35),
    yard: rule(0, 0, 0, 0),
  }),
});

/** Minimum clear width (metres) an alley must have before hosting a widened-bay tree. */
const ALLEY_MIN_CLEAR_WIDTH_M = 2.5;
const PLAZA_CROWN_CAP_M = 4.5;
const YARD_KITS_WITH_TREES: ReadonlySet<YardKit> = new Set(['cottage', 'farm', 'civic']);
const ALLEY_RANKS: ReadonlySet<string> = new Set(['alley', 'stepped_alley', 'secondary']);
const RING_NUDGES = [0, 0.15, -0.15, 0.3, -0.3, 0.45, -0.45, 0.6, -0.6] as const;

const REGIME_SPECIES: Readonly<
  Record<CivilRegime, Readonly<Record<VillageTreeSpaceKind, readonly TreeSpeciesId[]>>>
> = {
  rural: {
    plaza: ['english_oak', 'blossom_maple', 'silver_birch'],
    alley: ['silver_birch', 'orchard_tree'],
    yard: ['orchard_tree', 'silver_birch'],
  },
  medieval_town: {
    plaza: ['english_oak', 'blossom_maple', 'silver_birch'],
    alley: ['silver_birch', 'orchard_tree'],
    yard: ['orchard_tree', 'silver_birch'],
  },
  castle_citadel: {
    plaza: ['english_oak', 'silver_birch', 'scots_pine'],
    alley: ['silver_birch', 'scots_pine'],
    yard: ['orchard_tree', 'silver_birch', 'norway_spruce'],
  },
  modern_urban: {
    plaza: ['urban_street_tree', 'blossom_maple', 'english_oak'],
    alley: ['urban_street_tree', 'blossom_maple'],
    yard: ['urban_street_tree'],
  },
};

export interface VillageTreeSite {
  readonly id: string;
  readonly space: VillageTreeSpaceKind;
  readonly asset: TreeSpeciesId;
  readonly zone: 'ground' | 'paved';
  readonly crownM?: number;
  readonly optional?: true;
  readonly spots: readonly Xz[];
}

/** Classifies a village tree prop id into its density-table space, or `null` for orchards/arterials. */
export const villageTreeSpaceOf = (propId: string): VillageTreeSpaceKind | null => {
  if (propId === 'tree_plaza' || propId.startsWith('tree_plaza_')) return 'plaza';
  if (propId.startsWith('tree_alley_')) return 'alley';
  if (propId.startsWith('tree_yard_')) return 'yard';
  return null;
};

/** Nominal canopy footprint area (m²) from `TREE_SPECIES_META.minSpreadM`. */
export const treeCanopyAreaM2 = (asset: string): number => {
  const id = resolveTreeAsset(asset);
  if (!id) return 0;
  const radius = TREE_SPECIES_META[id].minSpreadM * 0.5;
  return Math.PI * radius * radius;
};

/** Plaza + perimeter ring area (m²) for canopy coverage calculation. */
export const plazaAreaM2 = (plazaRadius: number): number => {
  const r = Math.max(1, plazaRadius + 2);
  return Math.PI * r * r;
};

const polylineLengthM = (points: readonly (readonly [number, number, number])[]): number => {
  let len = 0;
  for (let i = 1; i < points.length; i += 1) {
    const [a, b] = [points[i - 1]!, points[i]!];
    len += Math.hypot(b[0] - a[0], b[2] - a[2]);
  }
  return len;
};

/** Total area (m²) of eligible alley/secondary lanes with clear width >= 2.5 m. */
export const alleyAreaM2 = (
  lanes: readonly Pick<WorldCompiledLane, 'targetAlias' | 'rank' | 'width' | 'points'>[],
): number =>
  lanes.reduce((sum, lane) => {
    if (lane.targetAlias !== undefined || lane.width < ALLEY_MIN_CLEAR_WIDTH_M) return sum;
    if (!lane.rank || !ALLEY_RANKS.has(lane.rank)) return sum;
    return sum + polylineLengthM(lane.points) * lane.width;
  }, 0);

const yardOpenAreaForPlacement = (
  placement: Pick<WorldCompiledPlacement, 'role' | 'footprint'>,
  parcel: Pick<WorldCompiledParcel, 'width' | 'depth'> | undefined,
): number => {
  const prof = buildingRoleProfile(placement.role);
  if (!YARD_KITS_WITH_TREES.has(prof.yard)) return 0;
  const lotW = parcel ? parcel.width : placement.footprint[0] + prof.sideYardM * 2;
  const lotD = parcel ? parcel.depth : placement.footprint[1] + prof.backYardM;
  return Math.max(0, lotW * lotD - placement.footprint[0] * placement.footprint[1]);
};

const parcelMapFor = (parcels?: readonly WorldCompiledParcel[]) =>
  new Map((parcels ?? []).map((p) => [p.id, p]));

/** Total open yard area (m²) across a compiled settlement's eligible yards. */
export const settlementYardAreaM2 = (
  settlement: Pick<WorldCompiledSettlement, 'placements' | 'village'>,
): number => {
  const parcels = parcelMapFor(settlement.village?.parcels);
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

const biomeWeightForElevation = (id: TreeSpeciesId, elevation: number): number => {
  const w = TREE_SPECIES_META[id].biomeWeights;
  if (elevation >= 45) return (w.alpine_rock ?? 0) + (w.temperate_forest ?? 0) + 0.25;
  return (w.temperate_grass ?? 0) + (w.temperate_forest ?? 0) + 0.25;
};

const pickSpecies = (
  pool: readonly TreeSpeciesId[],
  elevation: number,
  available: readonly TreeSpeciesId[] | undefined,
  roll: number,
): TreeSpeciesId => {
  const candidates = available ? pool.filter((id) => available.includes(id)) : pool;
  if (candidates.length === 0) return pool[0]!;
  const weights = candidates.map((id) => biomeWeightForElevation(id, elevation));
  const total = weights.reduce((a, b) => a + b, 0);
  let acc = Math.min(Math.max(roll, 0), 1 - Number.EPSILON) * total;
  for (let i = 0; i < candidates.length; i += 1) {
    if (acc < weights[i]!) return candidates[i]!;
    acc -= weights[i]!;
  }
  return candidates[candidates.length - 1]!;
};

const ringSpots = (
  center: Xz,
  baseRad: number,
  slot: number,
  slots: number,
  radii: readonly number[],
): readonly Xz[] =>
  radii.flatMap((r) =>
    RING_NUDGES.map((n): Xz => {
      const a = baseRad + (slot / slots) * Math.PI * 2 + n;
      return [center[0] + Math.sin(a) * r, center[1] + Math.cos(a) * r];
    }),
  );

const buildPlazaSite = (
  plan: PlannedVillage,
  regime: CivilRegime,
  seed: number,
  index: number,
  available?: readonly TreeSpeciesId[],
): VillageTreeSite => {
  const baseRad = (plan.mainAxisDeg * Math.PI) / 180 + Math.PI / 4;
  const r = plan.plazaRadius;
  const [px, pz] = plan.plazaCenter;
  const pool = REGIME_SPECIES[regime].plaza;
  const basePrimary = regime === 'modern_urban' ? pool : pool.slice(0, 2);
  const fitPrimary = basePrimary.filter(
    (id) => TREE_SPECIES_META[id].minSpreadM <= r * 1.4 && (!available || available.includes(id)),
  );
  const primaryPool = fitPrimary.length > 0 ? fitPrimary : basePrimary;
  const rawGrove = pool.length > 2 ? pool.slice(2) : pool;
  const grovePool = available && rawGrove.some((id) => available.includes(id)) ? rawGrove : pool;
  const roll = hash2d(px + index * 7, pz - index * 11, seed + 577);
  const asset = pickSpecies(
    index === 0 ? primaryPool : grovePool,
    plan.plazaElevation,
    available,
    roll,
  );
  const radii = index === 0 ? [r - 1, r, r + 1] : [r + 0.5, r + 1.5, r + 2.5, r - 0.5];
  const slotOrder = index === 0 ? [0.5, 1.5, 2.5, 3.5] : [index + 0.5, index, index + 2];
  const spots = slotOrder.flatMap((s) => ringSpots(plan.plazaCenter, baseRad, s, 4, radii));
  const crownM =
    index === 0
      ? Math.min(PLAZA_CROWN_CAP_M, TREE_SPECIES_META[asset].minSpreadM * 0.5)
      : undefined;
  return {
    id: index === 0 ? 'tree_plaza' : `tree_plaza_${index + 1}`,
    space: 'plaza',
    asset,
    zone: 'paved',
    ...(crownM !== undefined ? { crownM } : {}),
    ...(index > 0 ? { optional: true as const } : {}),
    spots,
  };
};

const planPlazaSites = (
  plan: PlannedVillage,
  regime: CivilRegime,
  seed: number,
  available?: readonly TreeSpeciesId[],
): readonly VillageTreeSite[] => {
  const max = VILLAGE_TREE_DENSITY[regime].plaza.maxCount;
  return Array.from({ length: max }, (_, i) => buildPlazaSite(plan, regime, seed, i, available));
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
  regime: CivilRegime,
  seed: number,
  available?: readonly TreeSpeciesId[],
): readonly VillageTreeSite[] => {
  const density = VILLAGE_TREE_DENSITY[regime].alley;
  if (density.maxCount <= 0) return [];
  const pool = REGIME_SPECIES[regime].alley;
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

const rotateSpots = (spots: readonly Xz[], offset: number): readonly Xz[] => {
  if (spots.length <= 1 || offset === 0) return spots;
  const k = ((offset % spots.length) + spots.length) % spots.length;
  return [...spots.slice(k), ...spots.slice(0, k)];
};

const sitesForYard = (
  plan: PlannedVillage,
  pool: readonly TreeSpeciesId[],
  seed: number,
  available: readonly TreeSpeciesId[] | undefined,
  yard: BuildingYard,
  openAreaM2: number,
): readonly VillageTreeSite[] => {
  const kit = buildingRoleProfile(yard.entry.placement.role).yard;
  if (!YARD_KITS_WITH_TREES.has(kit)) return [];
  const target = yardTreeCountForArea(openAreaM2);
  if (target <= 0) return [];
  const spots = treeSpots(yard);
  if (spots.length === 0) return [];
  const [x, , z] = yard.entry.placement.position;
  const step = Math.max(1, Math.floor(spots.length / target));
  return Array.from({ length: target }, (_, k): VillageTreeSite => {
    const roll = hash2d(x + k * 5, z - k * 3, seed + 569);
    const asset = pickSpecies(pool, plan.plazaElevation, available, roll);
    return {
      id: `tree_yard_${yard.entry.placement.alias}_${k + 1}`,
      space: 'yard',
      asset,
      zone: 'ground',
      ...(k > 0 || kit !== 'civic' ? { optional: true as const } : {}),
      spots: rotateSpots(spots, k * step),
    };
  });
};

const planYardSites = (
  plan: PlannedVillage,
  regime: CivilRegime,
  seed: number,
  available: readonly TreeSpeciesId[] | undefined,
  yards: readonly BuildingYard[],
): readonly VillageTreeSite[] => {
  if (VILLAGE_TREE_DENSITY[regime].yard.maxCount <= 0) return [];
  const pool = REGIME_SPECIES[regime].yard;
  const parcels = parcelMapFor(plan.parcels);
  const measured = yards.map((yard, idx) => ({
    yard,
    idx,
    openAreaM2: yardOpenAreaForPlacement(
      yard.entry.placement,
      parcels.get(yard.entry.parcelId ?? ''),
    ),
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
 * and yards according to `VILLAGE_TREE_DENSITY` and regime/biome-appropriate `TREE_SPECIES_META`.
 */
export const planVillageTrees = (
  plan: PlannedVillage,
  regime: CivilRegime,
  seed: number,
  available?: readonly TreeSpeciesId[],
  yards?: readonly BuildingYard[],
): readonly VillageTreeSite[] => {
  if (plan.dressing === 'low') return [];
  const resolvedYards = yards ?? plan.entries.map((e) => buildingYard(plan, e));
  return [
    ...planPlazaSites(plan, regime, seed, available),
    ...planAlleySites(plan, regime, seed, available),
    ...planYardSites(plan, regime, seed, available, resolvedYards),
  ];
};

const spaceAreaFor = (
  ctx: DressingCtx,
  space: VillageTreeSpaceKind,
  yards?: readonly BuildingYard[],
): number => {
  if (space === 'plaza') return plazaAreaM2(ctx.village.plazaRadius);
  if (space === 'alley') return alleyAreaM2(ctx.lanes);
  const parcels = parcelMapFor(ctx.village.parcels);
  return (yards ?? []).reduce(
    (sum, y) =>
      sum + yardOpenAreaForPlacement(y.entry.placement, parcels.get(y.entry.parcelId ?? '')),
    0,
  );
};

const stampOneSite = (ctx: DressingCtx, site: VillageTreeSite): number => {
  const { spots, space, ...req } = site;
  if (placeTree(ctx, req, spots)) return treeCanopyAreaM2(req.asset);
  const canFallback =
    space === 'plaza' && req.id === 'tree_plaza' && ctx.trees.available.includes('silver_birch');
  return canFallback && placeTree(ctx, { id: req.id, asset: 'silver_birch', zone: req.zone }, spots)
    ? treeCanopyAreaM2('silver_birch')
    : 0;
};

const densityStep = (
  placed: number,
  canopyArea: number,
  area: number,
  asset: TreeSpeciesId,
  density: VillageTreeDensityRule,
  targetCov: number,
): 'stop' | 'skip' | 'stamp' => {
  if (placed >= density.maxCount) return 'stop';
  if (placed < density.minCount || area <= 0) return 'stamp';
  const cov = canopyArea / area;
  if (cov < density.canopyCoverage[0]) return 'stamp';
  if (cov >= targetCov) return 'stop';
  return (canopyArea + treeCanopyAreaM2(asset)) / area > density.canopyCoverage[1]
    ? 'skip'
    : 'stamp';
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
    const step = densityStep(placed, canopyArea, area, site.asset, density, targetCov);
    if (step === 'stop') break;
    if (step === 'skip') continue;
    const added = stampOneSite(ctx, site);
    if (added <= 0) continue;
    placed += 1;
    canopyArea += added;
  }
};
