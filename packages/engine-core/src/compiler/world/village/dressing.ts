import { forestTier, plantedYards, streetZone } from '../../../../../library/sdk/language/world';
import { createLazyValue } from '../../../lazy';
import { hash2d } from '../../../math/noise';
import { SourceFailureError } from '../../../project/source/failure';
import type { RecordEntry, RecordRegistry } from '../../../project/stdlib/records';
import { WORLD_SETTLEMENT_TIERS, type WorldSourceUnit } from '../../../project/world/contract';
import { failWorldLayout } from '../../../project/world/parseSpec';
import { tagMatcher } from '../../assets/tagQuery';
import { packCellKey } from '../../structure/tiles/voxelKey';
import {
  type FixtureCatalog,
  type SettlementTheme,
  TREE_SCALE_TIERS,
  type WorldCompiledFarmPlot as Plot,
  type WorldCompiledLane,
  type WorldCompiledParcel,
  type WorldCompiledPlacement,
  type WorldCompiledPoi,
  type WorldCompiledRoad,
  type WorldCompiledSettlement,
  type WorldNightLight,
  type WorldVillageExclusionMask,
  type WorldVillageProp,
} from '../contract';
import { kitBundle, validateKitRoles } from '../biome';
import {
  failTreeUse,
  type Growth,
  isVillageTree,
  resolveNaturalPropAsset,
  resolveTreeAsset,
  resolveTreeUse,
  type StreetOrCourtyardSpeciesId,
  type TreeSpeciesId,
  type TreeSpeciesMeta,
} from '../flora';
import {
  buildingAt,
  columnLevel,
  contactBox,
  distSegmentToPlacementBox,
  distToPlacementBox,
  type GridCellHit,
  growPlacementBox,
  intersectingCells,
  isPointInPlacement,
  isUnbuiltGround,
  pathHalfClearance,
  placementBounds,
  type PlacementBox,
  placementCenter,
  placementCorners,
  placementLocalOffset,
  placementsOverlap,
  placementWorldPoint,
  PROP_GAP_M,
  radiusBounds,
  roadClearanceIndex,
  WorldBoundsIndex,
  WorldSpatialBins,
  type WorldXzBounds,
} from '../footprint';
import {
  groundGeometry,
  mountOffset,
  type PlacementResolver,
  reserveFixture,
  reservePoi,
} from '../placement';
import { surfaceIndexOf, URBAN_ROAD_SURFACE_CODES } from '../roadCore';
import {
  blockCentre,
  columnAddress,
  columnCoordinate,
  type ColumnGrid,
  worldLod0ColumnGrid,
} from '../terrain';
import {
  buildLandUseWindow,
  distToPolyline2d,
  forestCrownIntersectsSettlement,
  hitsSettlementFootprint,
  type LandUseView,
  settlementAabb,
  settlementRadius,
} from '../walkability';
import {
  boxHitsPath,
  boxHitsStreet,
  createDressingClearance,
  createStreetTreePointBins,
  dressingRoads,
  expandBounds,
  firstStreetTreeObstacleViolation,
  hitsGameplayAnchor,
  indexPoiObstacles,
  isStreetTreeAsset,
  lampCrowdsTree,
  obstacleStreetViolation,
  parcelBox,
  pointBounds,
  segmentBounds,
  type SitePlanCtx as Plan,
  streetCrownBox,
  streetObstacleShape,
  streetPitBox,
  type StreetTreeObstacle,
  treeCrownBlocked,
} from './clearance';
import {
  allowsDistrict,
  clampAboveNeighborWater,
  districtName,
  type DistrictZoning,
  distToSegment2d,
  type DressingKits,
  type DressingRule as Rule,
  FIELD_DISTRICT,
  frontFaces,
  gridCellIndex,
  isWetCell,
  type Kit,
  measureSiteTerrain,
  type PlannedPlacementEntry,
  type PlannedPlacementEntry as Entry,
  type PlannedVillage,
  type Request,
  settlementSite,
  signMounts,
  siteProfile,
  snapCardinalDeg,
  type StreetEdge,
  type VillageTerrainEnv,
  type Xz,
} from './contract';
import {
  blocksStreetCrown,
  crowdsFixture,
  DOORWAY_CLEAR_M,
  isCellWet,
  isLampCovered,
  JOINT_GAP_M,
  MAX_PROP_STEP_M,
  PropPose,
  PropRequest,
  PropZone,
  TreeRequest,
  WALL_GAP_M,
} from './fixtures';

export interface DressingCtx {
  readonly resolver: PlacementResolver;
  readonly village: PlannedVillage;
  readonly env: VillageTerrainEnv;
  readonly lanes: readonly WorldCompiledLane[];
  readonly roads: readonly WorldCompiledRoad[];
  readonly landUse: LandUseView;
  readonly clearance: ReturnType<typeof createDressingClearance>['clearance'];
  readonly props: readonly WorldVillageProp[];
  readonly masks: WorldVillageExclusionMask[];
  readonly tally: Map<string, { requested: number; placed: number }>;
  readonly trees: VillageTreeScope;
}
import { buildVillageFootprintMask, wallOutward, type WallRun, wallRuns } from './groundworks';
import * as road from './lanes';
import {
  createBedTest,
  dirDeg,
  JUNCTION_PAD as pad,
  laneLength,
  pavedSquareM,
  sampleLanePoints,
  urbanJunctions,
  type UrbanJunctions,
  wearStreets,
} from './lanes';
import { type PlotPoint, plotTransform } from './lots';
import { plazaRing } from './streets';

type RecordKit = RecordEntry<'dressing_kit'>;
type Item = Kit['items'][number];

const invalid = (file: string, message: string): never => {
  throw new SourceFailureError([{ code: 'world.dressing', file, message }]);
};

const range = (file: string, value: readonly number[] | undefined, min: number, max: number) => {
  if (
    value &&
    (!value.every(Number.isInteger) || value[0]! < min || value[1]! > max || value[1]! < value[0]!)
  )
    invalid(file, 'Invalid dressing range ' + value.join(', '));
};

const accepts = (fixtures: FixtureCatalog, growth: Growth, at: Item['at'], asset: string) => {
  if (at === 'grove') return isVillageTree(growth, asset);
  if (at === 'hedgerow' || at === 'shrub') return !!resolveNaturalPropAsset(growth, asset);
  return Object.hasOwn(fixtures, asset);
};

const validCrop = (items: readonly Request[]) => {
  const first = items[0];
  if (first?.at === 'stock') return items.length <= 4 && items.every((item) => item.at === 'stock');
  return items.length === 1 && !!first?.spacing && (first.at === 'row' || first.at === 'grove');
};

const requests = (row: RecordKit, fixtures: FixtureCatalog, growth: Growth): Request[] => {
  const { file, id, value } = row;
  return value.items.map((item) => {
    range(file, item.count, 0, 128);
    if (!!item.asset === !!item.query)
      return invalid(file, id + ' requires one asset or query per item');
    if ((value.zone === 'overhead') !== (item.mount === 'span'))
      return invalid(file, id + ' requires span mounts only for overhead items');
    if ((item.at === 'hedgerow' || item.at === 'shrub') && !item.role)
      return invalid(file, id + ' requires a planting role');
    let asset = item.asset;
    if (item.query) {
      const match = tagMatcher(item.query);
      asset = Object.keys(fixtures)
        .sort()
        .find((key) => match([key, fixtures[key]!.kind]));
    }
    if (!asset || !accepts(fixtures, growth, item.at, asset))
      return invalid(file, id + ' has no matching fixture for ' + (asset ?? 'query'));
    return { ...item, asset, family: resolveNaturalPropAsset(growth, asset)?.family };
  });
};

const key = ({ file, id }: RecordKit) => file + '#' + id;

const zoneRules = (kits: DressingKits | undefined, ids: readonly string[], zone: Kit['zone']) =>
  ids.flatMap((id) => {
    const rule = kits?.get(id);
    return rule?.zone === zone ? [rule] : [];
  });

export const kitReferences = (kits: DressingKits, ids: Iterable<string> = kits.keys()) => {
  const fixtures = new Set<string>();
  const stamps = new Set<string>();
  for (const id of ids)
    for (const { asset, at, family } of kits.get(id)!.items) {
      if (at === 'grove') stamps.add(asset);
      else if (at === 'shrub' || at === 'hedgerow') stamps.add(family!);
      else fixtures.add(asset);
    }
  return { fixtures, stamps };
};

export const resolveDressingKits = (
  records: RecordRegistry,
  fixtures: FixtureCatalog,
  growth: Growth,
): DressingKits => {
  for (const theme of records.all('dressing_theme')) validateKitRoles(kitBundle(records, theme));
  const kits = new Map<string, Rule>();
  for (const row of records.all('dressing_kit')) {
    const { zone, when, budget, crop } = row.value;
    range(row.file, when?.tier, 1, WORLD_SETTLEMENT_TIERS.length);
    const items = requests(row, fixtures, growth);
    if (crop && (zone !== 'field' || !validCrop(items)))
      invalid(row.file, 'Invalid field role ' + crop);
    if (items.some((i) => i.at === 'hedgerow' && (zone !== 'field' || !i.spacing)))
      invalid(row.file, 'Invalid field border');
    const match = tagMatcher(when?.tags ?? {});
    kits.set(key(row), {
      zone,
      crop,
      match,
      tier: when?.tier,
      items,
      budget: budget?.per_site ?? Infinity,
    });
  }
  return kits;
};

type Site = Pick<DressingCtx, 'env' | 'village'>;

const allocate = (items: readonly Request[], budget: number, site: Xz) => {
  if (!Number.isFinite(budget) && items.every((item) => !item.count)) return [...items];
  const capped = Number.isFinite(budget);
  return items.flatMap((item, index) => {
    if (!budget) return [];
    const [lo, hi] = item.count ?? [1, 1];
    const sample = hash2d(site[0] + index, site[1], 631, 'decimeter');
    const count = Math.min(budget, hi, lo + Math.floor(sample * (hi - lo + 1)));
    budget -= count;
    if (!count) return [];
    return capped || item.count ? [{ ...item, count: [count, count] as const }] : [item];
  });
};

export const siteItems = (
  kits: DressingKits | undefined,
  ids: readonly string[],
  zone: Kit['zone'],
  tags: readonly string[],
  site: Xz,
  { tier, measured }: { tier?: number; measured?: boolean },
) =>
  zoneRules(kits, ids, zone).flatMap((rule) => {
    if (rule.crop && !tags.includes(rule.crop)) return [];
    if (rule.tier && (tier === undefined || tier < rule.tier[0] || tier > rule.tier[1])) return [];
    if (!rule.match(tags)) return [];
    // Measured slots each own their budget. Unmeasured sites share it across requests.
    return measured
      ? rule.items.flatMap((item) => allocate([item], rule.budget, site))
      : allocate(rule.items, rule.budget, site);
  });

const zoneItems = (
  ctx: Site,
  zone: Kit['zone'],
  tags: readonly string[] = [],
  site: Xz = ctx.village.at,
) => {
  const tier = WORLD_SETTLEMENT_TIERS.indexOf(ctx.village.tier) + 1;
  const siteTags = [...tags, ctx.village.palette, ctx.village.theme.tag];
  return siteItems(ctx.env.kits, ctx.village.theme.dressing, zone, siteTags, site, { tier });
};

const yardTags = ({ building }: PlannedPlacementEntry['placement']) => {
  const yard = siteProfile(building).yard;
  return [...(building?.tags ?? []), yard];
};

const street = (ctx: Site, at: Request['at']) =>
  zoneItems(ctx, streetZone).find((it) => it.at === at);

type Options = Omit<Parameters<typeof placeProp>[1], 'asset' | 'id'>;

type Mount = Omit<Parameters<typeof tryMountProp>[1], 'asset' | 'id'>;

type Cells = Iterable<PropPose>;

type Prop = Parameters<typeof placeProp>[1];

const stand = (ctx: DressingCtx, { asset, at, role }: Request, req: Prop, poses: Cells) => {
  if (at === 'grove') {
    const spots = Array.from(poses, (p) => p.at);
    const spot = placeTree(ctx, { ...req, asset }, spots);
    return spot ? { at: spot, facingDeg: 0 } : null;
  }
  if (at === 'hedgerow' || at === 'shrub') {
    const points = Array.from(poses);
    const spots = points.map((p) => p.at);
    const alongDeg = at === 'hedgerow' ? points[0]?.facingDeg : undefined;
    const plant = {
      id: req.id,
      kind: role!,
      asset,
      alongDeg,
      ...(req.farmDressing && { farmDressing: req.farmDressing }),
    };
    return placePlant(ctx, plant, spots);
  }
  const pose = placeProp(ctx, req, poses);
  if (pose && req.ownerAlias !== undefined) markGarden(ctx, asset, pose);
  return pose;
};

const ground = (ctx: DressingCtx, item: Request, options: Options = {}) => {
  const solve = solveSite(item);
  const { asset } = item;
  return (id: string, cells: Cells, overrides?: Options, repeats = 1) => {
    let result: PropPose | null = null;
    const place = (poses: Cells, i: number) => {
      const req = { ...options, ...overrides, id: i ? id + '_' + (i + 1) : id, asset };
      return stand(ctx, item, req, poses);
    };
    solve(cells, (poses, i) => (result = place(poses, i)), repeats);
    return result as PropPose | null;
  };
};

const mountSite = (ctx: DressingCtx, item: Request, used: Xz[] = []) => {
  const solve = solveSite(item, used);
  return (cells: Cells, name: (index: number) => string, params: Mount, limit = 1) => {
    const place = (poses: Cells, i: number) => {
      const req = { id: name(i), asset: item.asset, ...params };
      for (const pose of poses) if (tryMountProp(ctx, req, pose)) return pose;
      return null;
    };
    return solve(cells, place, limit) > 0;
  };
};

const markGarden = (ctx: DressingCtx, asset: string, pose: PropPose) => {
  const { kind, half } = ctx.clearance.fixtures[asset]!;
  if (kind !== 'garden') return;
  const halfSize: Xz = [half[0] + 0.4, half[1] + 0.4];
  ctx.masks.push({ kind, center: pose.at, halfSize, rotationDeg: pose.facingDeg });
};

function* available(cells: Iterator<PropPose>, used: readonly Xz[], gap: number) {
  for (let step = cells.next(); !step.done; step = cells.next()) {
    const [x, z] = step.value.at;
    if (!gap || used.every(([a, b]) => Math.hypot(x - a, z - b) >= gap)) yield step.value;
  }
}

/** A site shares one count and one spacing check across all candidate groups. */
const solveSite = (item: Request, used: Xz[] = []) => {
  let remaining = item.count?.[0] ?? Infinity;
  const gap = item.spacing ?? 0;
  return (
    poses: Cells,
    place: (available: Cells, index: number) => PropPose | null,
    repeats = 1,
  ) => {
    const cells = poses[Symbol.iterator]();
    let placed = 0;
    while (remaining && placed < repeats) {
      const pose = place(available(cells, used, gap), placed);
      if (!pose) break;
      if (gap) used.push(pose.at);
      placed++;
      remaining--;
    }
    return placed;
  };
};

/** A measured site has one fixed pose. Preserve the resolver's conflict for the placement report. */
export const reserveMeasuredSite = (
  item: Request,
  used: Xz[],
  prop: WorldCompiledPoi,
  resolver: PlacementResolver,
  fixtures: FixtureCatalog,
) => {
  const [x, , z] = prop.position;
  const solve = solveSite(item, used);
  let reason: string | null = 'site spacing';
  solve([{ at: [x, z], facingDeg: prop.facingDeg }], (cells) => {
    const pose = cells[Symbol.iterator]().next().value;
    if (!pose) return null;
    reason = reservePoi(resolver, fixtures, prop);
    return reason ? null : pose;
  });
  return reason;
};

const shared = (ctx: DressingCtx, at: Xz, facingDeg: number, width: number, reach: number) => {
  const walls = ctx.clearance.retaining(pointBounds(at, reach));
  if (walls.some((w) => distToSegment2d(at, w.start, w.end) < reach)) return true;
  const box: PlacementBox = { position: [at[0], 0, at[1]], facingDeg, footprint: [width, 0.8] };
  return ctx.clearance
    .ground(box)
    .some(
      (b) =>
        b.footprint[0] === width &&
        Math.abs(b.facingDeg - facingDeg) % 180 < 1 &&
        placementsOverlap(box, b),
    );
};

/** Fit whole-cell panels between endpoints and split the remainder evenly. */
const panelRun = (a: Xz, b: Xz, stride: number): readonly Xz[] => {
  const len = Math.hypot(b[0] - a[0], b[1] - a[1]);
  const n = Math.floor(len / stride + 1e-6);
  if (n < 1) return [];
  const pad = (len - n * stride) * 0.5;
  return Array.from({ length: n }, (_, i): Xz => {
    const t = (pad + (i + 0.5) * stride) / len;
    return [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t];
  });
};

const placeBoundary = (
  ctx: DressingCtx,
  prefix: string,
  a: Xz,
  b: Xz,
  gateAt: 0 | 'middle' | null,
  plotId?: string,
): void => {
  const items = zoneItems(ctx, 'enclosure', [], a);
  const panel = items.find((i) => i.at === 'boundary');
  const gate = items.find((i) => i.at === 'gate');
  if (!panel || !gate) return;
  const pitch = panel.spacing ?? ctx.clearance.fixtures[panel.asset]!.half[0] * 2;
  const facingDeg = ((Math.atan2(-(b[1] - a[1]), b[0] - a[0]) * 180) / Math.PI + 360) % 360;
  const { step } = worldLod0ColumnGrid(ctx.env);
  const stride = Math.max(1, Math.floor(pitch / step)) * step;
  let row: number | undefined;
  const farmDressing = plotId === undefined ? undefined : { plotId, role: 'boundary' };
  const options = { joins: true, scale: stride / pitch, farmDressing } as const;
  const bind = (item: NonNullable<typeof panel>) => ({
    kind: ctx.clearance.fixtures[item.asset]!.kind,
    place: ground(ctx, item, options),
  });
  const panels = bind({ ...panel, spacing: undefined }),
    opening = bind(gate);
  const run = panelRun(a, b, stride);
  const order = Array.from(run.keys());
  const middle = Math.floor(run.length / 2);
  if (gateAt === 'middle') order.sort((i, j) => Math.abs(i - middle) - Math.abs(j - middle));
  const theta = (facingDeg * Math.PI) / 180;
  const dx = Math.sin(theta),
    dz = Math.cos(theta);
  for (const i of order) {
    const [x, z] = run[i]!;
    const rows = row === undefined ? [0, 1, -1, 2] : [row];
    const points = rows.map((r): Xz => [x + r * step * dx, z + r * step * dz]);
    const poses = points
      .filter((p) => !shared(ctx, p, facingDeg, stride, pitch / 2 + 0.3))
      .map((at) => ({ at, facingDeg }));
    const { kind, place } = gateAt !== null && row === undefined ? opening : panels;
    const placed = place(`${kind}_${prefix}_${i + 1}`, poses);
    if (placed && row === undefined) {
      row = ((placed.at[0] - x) * dx + (placed.at[1] - z) * dz) / step;
    }
  }
};

/** Fences a back yard in from the rear wall line, with a gate in the side that has an alley. */
const encloseYard = (ctx: DressingCtx, yard: BuildingYard): void => {
  const { lot, wall, entry } = yard;
  const inset = 0.15;
  const back = lot.backZ + inset;
  if (-wall.z - back < 2) return;
  const [x0, x1] = [lot.minX + inset, lot.maxX - inset];
  const at = (x: number, z: number) => yardPoint(yard, x, z);
  const { alias } = entry.placement;
  const front = -wall.z;
  placeBoundary(ctx, `${alias}_back`, at(x0, back), at(x1, back), null);
  placeBoundary(ctx, `${alias}_left`, at(x0, front), at(x0, back), 0);
  placeBoundary(ctx, `${alias}_right`, at(x1, front), at(x1, back), null);
};

/** Rings a field with the same boundary, its gate toward the village. */
const encloseField = (ctx: DressingCtx, plot: Plot, corner: PlotPoint): void => {
  const [hw, hd] = [plot.size[0] * 0.5 + 0.5, plot.size[1] * 0.5 + 0.5];
  const ring = [corner(-hw, -hd), corner(hw, -hd), corner(hw, hd), corner(-hw, hd)];
  const sides = ring.map((a, i) => ({ a, b: ring[(i + 1) % 4]! }));
  const [x, z] = ctx.village.plazaCenter;
  const toPlaza = ({ a, b }: (typeof sides)[number]) =>
    Math.hypot((a[0] + b[0]) * 0.5 - x, (a[1] + b[1]) * 0.5 - z);
  const gateSide = sides.reduce((best, side) => (toPlaza(side) < toPlaza(best) ? side : best));
  const { id } = plot;
  sides.forEach((s, i) =>
    placeBoundary(ctx, id + '_' + (i + 1), s.a, s.b, s === gateSide ? 'middle' : null, id),
  );
};

const isFieldFree = (ctx: Plan, box: PlacementBox, outfield: readonly PlacementBox[]) => {
  const wide = growPlacementBox(box, 1.5);
  return !(
    outfield.some((o) => placementsOverlap(wide, o)) ||
    ctx.local.hitsParcel(box) ||
    ctx.local.some(wide, (p) => placementsOverlap(wide, p)) ||
    ctx.prior.some(wide, (p) => placementsOverlap(wide, p)) ||
    hitsGameplayAnchor(ctx.anchors, box) ||
    boxHitsStreet(box, ctx.edges, 1) ||
    ctx.world.corridors.hits(box) ||
    ctx.world.keepouts.hits(box, ctx.spec.name)
  );
};

function* fieldCandidates(ctx: Plan, fortified: boolean): Iterable<PlacementBox> {
  const outer = ctx.spec.radius + (fortified ? -8 : 14);

  const [cx, cz] = ctx.plazaCenter;
  const phase = hash2d(cx, cz, 313, 'decimeter');
  for (let rad = ctx.spec.radius * 0.5; rad <= outer; rad += 3) {
    for (let a = 0; a < 32; a += 1) {
      const ang = ((a + phase) / 32) * Math.PI * 2;
      const x = Math.round(cx + Math.sin(ang) * rad),
        z = Math.round(cz + Math.cos(ang) * rad);
      const h = hash2d(x, z, 317, 'decimeter');
      const size = [8 + Math.floor(h * 3) * 2, 8 + (Math.floor(h * 7) % 3)] as const;
      const facingDeg = Math.abs(Math.sin(ang)) > 0.7 ? 90 : 0;
      yield { position: [x, 0, z], facingDeg, footprint: size };
    }
  }
}

/** Works the open ground between and behind the outer lots as crop, orchard and pasture plots. */
export const planFarmPlots = (ctx: Plan, fortified: boolean): readonly Plot[] => {
  if (!allowsDistrict(ctx.zoning, FIELD_DISTRICT)) return [];
  const tier = ctx.theme.scale[ctx.zoning.tier];
  if (!ctx.theme.features.farmland || !tier.fields) return [];
  const roles = zoneRules(ctx.env.kits, ctx.theme.dressing, 'field').flatMap(
    (rule) => rule.crop ?? [],
  );
  if (!roles.length) return [];
  const taken: PlacementBox[] = [];
  const plots: Plot[] = [];
  const first = Math.floor(hash2d(...ctx.plazaCenter, 331, 'decimeter') * roles.length);
  for (const box of fieldCandidates(ctx, fortified)) {
    if (plots.length >= tier.fields) break;
    if (!isFieldFree(ctx, box, taken)) continue;
    const [x, , z] = box.position;
    const ground = measureSiteTerrain(ctx.env, x, z, box.facingDeg, box.footprint);
    if (ground.outOfBounds || ground.wet || ground.relief > 3.5) continue;
    taken.push(box);
    const id = `farm_${plots.length + 1}`;
    const { env } = ctx;
    const index = gridCellIndex(env, x, z);
    const elevation = clampAboveNeighborWater(env, index, Math.round(ground.meanH));
    const cropKind = roles[(first + plots.length) % roles.length]!;
    const { facingDeg, footprint: size } = box;
    plots.push({ id, parcelId: id, center: [x, z], facingDeg, size, elevation, cropKind });
  }
  return plots;
};

/** The parcel record behind a farm plot, so masks and audits see fields like any other lot. */
export const farmPlotParcel = (plot: Plot, zoning: DistrictZoning): WorldCompiledParcel => {
  const [width, depth] = plot.size;
  const shape = { center: plot.center, streetFacingDeg: plot.facingDeg, width, depth };
  const boundary = placementCorners(parcelBox(shape));
  return {
    ...shape,
    id: plot.parcelId,
    streetId: 'field',
    boundary,
    frontageEdge: [boundary[3]!, boundary[2]!],
    elevation: plot.elevation,
    districtRole: FIELD_DISTRICT,
    districtName: districtName(zoning, FIELD_DISTRICT),
    parcelKind: 'farmland_plot',
  };
};

const gridOffsets = (span: number, pitch: number): readonly number[] => {
  const n = Math.max(1, Math.floor(span / pitch));
  return Array.from({ length: n }, (_, i) => (i - (n - 1) * 0.5) * pitch);
};

const fillPlot = (ctx: DressingCtx, plot: Plot, at: PlotPoint, role: string, items: Request[]) => {
  const {
    id,
    size: [w, h],
    facingDeg,
    elevation: levelY,
  } = plot;
  const options = { levelY, farmDressing: { plotId: id, role } };
  const cell = (x: number, z: number) => [{ at: at(x, z), facingDeg }];
  const item = items[0]!;
  if (item.at === 'stock') {
    const xs = [-1, 1, 1, -1],
      zs = [-1, 1, -1, 1];
    items.forEach((it, i) => {
      const name = ctx.clearance.fixtures[it.asset]!.kind;
      ground(ctx, it, options)(`${name}_${id}_${i + 1}`, cell((xs[i]! * w) / 4, (zs[i]! * h) / 4));
    });
    return;
  }
  const { spacing, ...row } = item;
  if (!spacing) return;
  const place = ground(ctx, { ...row, spacing: undefined }, { ...options, joins: true });
  const name = row.at === 'grove' ? role : 'crop';
  const xs = gridOffsets(w, spacing);
  for (const z of gridOffsets(h, spacing))
    for (const x of xs) place(`${name}_${id}_${x}_${z}`, cell(x, z));
};

/** Grows what each farm plot says it grows, inside its own boundary. */
export const dressFields = (ctx: DressingCtx): void => {
  for (const plot of ctx.village.farmPlots) {
    const role = plot.cropKind;
    const at = plotTransform(plot);
    const items = zoneItems(ctx, 'field', [role], at(0, 0)).filter(
      (item) => item.at !== 'hedgerow',
    );
    if (!items.length) continue;
    fillPlot(ctx, plot, at, role, items);
    if (ctx.village.dressing === 'low') continue;
    encloseField(ctx, plot, at);
    plantHedgerow(ctx, plot, at);
  }
};

/** Grows a hedgerow along the outer side of a field, away from the village, and turns its corners. */
const plantHedgerow = (ctx: DressingCtx, plot: Plot, at: PlotPoint): void => {
  if (!ctx.trees.shrubs) return;
  const hedge = zoneItems(ctx, 'field').find((item) => item.at === 'hedgerow');
  if (!hedge?.spacing) return;
  const [hw, hd] = [plot.size[0] * 0.5 + 2, plot.size[1] * 0.5 + 2];
  const { plazaCenter } = ctx.village;
  const away = (p: Xz): number => Math.hypot(p[0] - plazaCenter[0], p[1] - plazaCenter[1]);
  const far = away(at(0, hd)) > away(at(0, -hd)) ? hd : -hd;
  const place = ground(
    ctx,
    { ...hedge, spacing: undefined },
    { farmDressing: { plotId: plot.id, role: hedge.role! } },
  );
  gridOffsets(hw * 2, hedge.spacing).forEach((x, i) =>
    place(`hedge_${plot.id}_${i + 1}`, [{ at: at(x, far), facingDeg: plot.facingDeg }]),
  );
};

type Ground = 'framed' | 'verge' | 'outside';

const survey = (ctx: DressingCtx) => {
  const { env, lanes, village } = ctx;
  const { plazaCenter, plazaRadius, center } = village;
  const { step } = worldLod0ColumnGrid(env);
  const coordinate = (n: number) => columnCoordinate(env, n, step);
  const point = ([x, z]: Xz): Xz => [coordinate(x), coordinate(z)];
  const main = lanes.filter((l) => l.rank === 'avenue' && !l.targetAlias);
  const paths = [...lanes, ...ctx.roads];
  const paved = pavedSquareM(village),
    bed = createBedTest(ctx.props);
  const classify = (at: Xz): Ground => {
    const distance = (l: (typeof paths)[number]) => distToPolyline2d(...at, l.points);
    const radius = Math.hypot(at[0] - plazaCenter[0], at[1] - plazaCenter[1]);
    if (center !== 'none' && radius <= paved)
      return bed(at, radius, Math.min(...paths.map(distance))) ? 'verge' : 'framed';
    const inside = (l: (typeof paths)[number]) => distance(l) <= l.width / 2 + 0.1;
    if (main.some(inside)) return 'framed';
    if (paths.some(inside)) return 'outside';
    if (radius < plazaRadius + step) return 'verge';
    return main.some((l) => distance(l) < l.width / 2 + step * 1.5 + 0.1) ? 'verge' : 'outside';
  };
  return { step, main, point, read: memoize((col) => classify(point(col))) };
};

const memoize = (classify: (col: Xz) => Ground) => {
  const known = new Map<number, Ground>();
  return (col: Xz) => {
    const key = packCellKey(...col);
    if (!known.has(key)) known.set(key, classify(col));
    return known.get(key);
  };
};

const framedColumns = (
  { env, village }: DressingCtx,
  { step, main, read }: ReturnType<typeof survey>,
) => {
  const framed = new Map<number, Xz>();
  const scan = (x: number, z: number, r: number) => {
    const left = columnAddress(env, x - r, step),
      top = columnAddress(env, z - r, step);
    const span = Math.ceil((2 * r) / step);
    for (let j = 0; j <= span; j++)
      for (let i = 0; i <= span; i++) {
        const col: Xz = [left + i, top + j];
        if (read(col) === 'framed') framed.set(packCellKey(...col), col);
      }
  };
  scan(...village.plazaCenter, village.plazaRadius + 2);
  for (const l of main) for (const [x, , z] of l.points) scan(x, z, l.width / 2 + 1);
  return [...framed.values()].sort((a, b) => a[1] - b[1] || a[0] - b[0]);
};

// The shared ground solver checks the entire footprint. Also keep the column centre clear.
const setKerb = (ctx: DressingCtx, at: Xz, [dx, dz]: Xz, place: ReturnType<typeof ground>) => {
  const { env, clearance } = ctx;
  const [x, z] = at;
  if (ctx.landUse.sample(x, z) === 'wild' || isWetCell(env, gridCellIndex(env, x, z))) return;
  if (
    clearance
      .buildings(pointBounds(at, 0.25))
      .some((e) => isPointInPlacement(e.placement, x, z, 0.25))
  )
    return;
  const levelY = groundY(env, at);
  const half = worldLod0ColumnGrid(env).step / 2;
  for (const d of [-half, half]) if (groundY(env, [x + dx * d, z + dz * d]) !== levelY) return;
  place('kerb_' + ctx.props.length, [{ at, facingDeg: dx ? 90 : 0 }], { levelY });
};

const layKerbs = (ctx: DressingCtx): void => {
  const item = zoneItems(ctx, 'kerb').find((i) => i.at === 'edge');
  if (!item) return;
  const place = ground(ctx, item, { optional: true, joins: true, zone: 'paved' });
  const grid = survey(ctx);
  const { read, point } = grid;
  const columns = framedColumns(ctx, grid);
  for (const offset of [1, 2]) {
    for (const col of columns) {
      for (const side of [
        [1, 0],
        [-1, 0],
        [0, 1],
        [0, -1],
      ] as const) {
        const next: Xz = [col[0] + offset * side[0], col[1] + offset * side[1]];
        if (read(next) !== 'verge') continue;
        setKerb(ctx, point(next), side, place);
      }
    }
  }
};

type LaneSample = road.LaneSample;

type Margin = Parameters<UrbanJunctions['near']>[2];

type Junction = UrbanJunctions['ordered'][number];

function* signalCells(ix: Junction, width: number, [ux, uz]: Xz): Iterable<PropPose> {
  const [x, z] = ix.node.pos;
  for (const d of [2.8, 3.4, 4.1]) {
    const along = ix.boxHalf + d;
    for (const side of sides)
      for (const extra of [0.85, 1.25, 1.7]) {
        const lat = (width / 2 + extra) * side;
        const at: Xz = [x + ux * along - uz * lat, z + uz * along + ux * lat];
        yield { at, facingDeg: road.dirDeg(uz * side, -ux * side) };
      }
  }
}

type City = { ctx: DressingCtx; junctions: UrbanJunctions };

const optional = { optional: true } as const;

const signals = ({ ctx, junctions }: City) => {
  const item = street(ctx, 'junction');
  if (!item) return;
  let seq = 0;
  for (const ix of junctions.ordered) {
    if (
      ix.branches.length < 3 &&
      !ix.branches.some((b) => ['avenue', 'ring'].includes(b.edge.rank))
    )
      continue;
    const place = ground(ctx, item, optional);
    let remaining = ctx.village.dressing === 'low' ? 2 : 4;
    for (const { edge, dir } of ix.branches) {
      if (!remaining) break;
      if (place('traffic_signal_' + ++seq, signalCells(ix, edge.width, dir))) remaining--;
    }
  }
};

const shifted = (s: LaneSample, d: number): LaneSample => ({
  ...s,
  at: [s.at[0] + s.dir[0] * d, s.at[1] + s.dir[1] * d],
});

const nearMiddle = (s: LaneSample, d: number) =>
  s.totalLen >= 10 && Math.abs(s.dist - s.totalLen * 0.5) <= d;

const sides = [1, -1] as const;

type Side = (typeof sides)[number];

const curb = (ctx: DressingCtx, width: number, item: Request | undefined, along = false) => {
  if (!item) return;
  const { asset } = item;
  const depth =
    item.at === 'grove' ? road.STREET_CROWN_M : ctx.clearance.fixtures[asset]!.half[along ? 0 : 1];
  const place = ground(ctx, item, optional);
  return (id: string, s: LaneSample, side?: Side) => {
    const poses = (side ? [side] : sides).flatMap((dir) =>
      road.curbPoses(s, width, depth, dir, along),
    );
    return place(id, poses);
  };
};

function* samples(city: City, lane: WorldCompiledLane, pitch: number, pad: Margin) {
  for (const [i, s] of road.sampleLanePoints(lane, pitch).entries())
    if (!city.junctions.near(...s.at, pad)) yield { i, s };
}

const lampCells = (junctions: UrbanJunctions, pad: Margin, depth: number, step: number) => {
  const offsets = [0, step, -step, 2 * step, -2 * step];
  return (s: LaneSample, width: number, i: number) =>
    offsets.flatMap((d) => {
      const p = shifted(s, d);
      return junctions.near(...p.at, pad) ? [] : road.curbPoses(p, width, depth, i % 2 ? -1 : 1);
    });
};

const lamps = (city: City, item: Request, main: boolean) => {
  const { ctx, junctions } = city;
  const { step } = worldLod0ColumnGrid(ctx.env);

  const depth = ctx.clearance.fixtures[item.asset]!.half[1];
  const margin = main ? pad.arterial : pad.secondary;
  const prefix = (main ? 'arterial_' : 'side_') + item.asset + '_';
  const pitch = main ? 4.8 : 13;
  const candidates = lampCells(junctions, margin, depth, step);
  let seq = 0;
  for (const lane of ctx.lanes.filter(main ? road.isArterialLane : road.isSecondaryOrAlley)) {
    const place = ground(ctx, item, optional);
    for (const { i, s } of samples(city, lane, pitch, margin)) {
      if (main && nearMiddle(s, 3.5)) continue;
      const poses = candidates(s, lane.width, i);
      if (place(prefix + (seq + 1), poses)) seq++;
    }
  }
};

const boulevards = (city: City) => {
  const { ctx } = city;
  const pitch = { high: 4.8, medium: 5.8, low: 8.5 }[ctx.village.dressing];
  const tree = street(ctx, 'grove'),
    post = street(ctx, 'gate');
  let seq = 0,
    bus = 0;
  for (const lane of ctx.lanes.filter(road.isArterialLane)) {
    const { width } = lane;
    const stop = curb(ctx, width, street(ctx, 'midpoint'));
    const bin = curb(ctx, width, street(ctx, 'verge'));
    const pair = [tree, post]
      .filter((item) => item !== undefined)
      .map((item) => ({ asset: item.asset, stand: curb(ctx, width, item)! }));
    let needsStop = ctx.village.dressing !== 'low';
    for (const { i, s } of samples(city, lane, pitch, pad.arterial)) {
      if (needsStop && nearMiddle(s, pitch)) {
        const id = 'bus_shelter_' + ++bus;
        const side = sides.find((dir) => stop?.(id, s, dir));
        if (side) {
          bin?.('urban_trash_bin_bus_' + bus, shifted(s, 2.1), side);
          needsStop = false;
          continue;
        }
      }
      sides.forEach((side, j) => {
        if (!pair.length) return;
        const { asset, stand } = pair[(i + j) % pair.length]!;
        stand('arterial_' + asset + '_' + ++seq, s, side);
      });
    }
  }
};

const alleys = (city: City) => {
  const { ctx } = city;
  const pitch = { high: 6.5, medium: 8, low: 11 }[ctx.village.dressing];
  let poles = 0,
    wires = 0,
    bins = 0;
  for (const lane of ctx.lanes.filter(road.isSecondaryOrAlley)) {
    const pole = curb(ctx, lane.width, street(ctx, 'cable'), true);
    const bin = curb(ctx, lane.width, street(ctx, 'verge'));
    const chain: AcceptedPole[] = [];
    for (const { i, s } of samples(city, lane, pitch, pad.secondary)) {
      if (!pole?.('utility_pole_' + ++poles, s)) continue;
      const [x, y, z] = ctx.props.at(-1)!.position;
      chain.push({ at: [x, z], y });
      if (ctx.village.dressing !== 'low' && i % 2 === 0)
        bin?.('urban_trash_bin_alley_' + ++bins, s, -1);
    }
    for (let i = 1; i < chain.length; i++)
      mountUtilityWireSpan(ctx, chain[i - 1]!, chain[i]!, 'utility_wire_' + ++wires);
  }
};

const mountUrbanStorefrontSigns = (ctx: DressingCtx, yard: BuildingYard, flip: 1 | -1): void => {
  const { placement: p, structureRef } = yard.entry;
  const alias = p.alias;
  if (!structureRef) return;
  const mount = (item: Request | undefined, prefix: string, target: number, dy = 0) => {
    if (!item) return;
    const spec = ctx.clearance.fixtures[item.asset]!;
    const faces = frontFaces(structureRef, spec.mountHeightM![1] + dy, target);
    const cells = faces
      .filter(([x]) => item.at !== 'door' || Math.abs(x - target) <= spec.half[0])
      .map(([x, z]) => ({ at: yardPoint(yard, x, z + spec.half[1]), facingDeg: p.facingDeg }));
    return mountSite(ctx, item)(cells, () => prefix + alias, { levelY: p.position[1] + dy });
  };
  const door = street(ctx, 'door'),
    sign = street(ctx, 'sign');
  const awning = mount(door, 'shop_awning_', yard.doorX);
  const side = flip * yard.wall.x;
  mount(street(ctx, 'side'), 'neon_vert_', side);
  if (!sign) return;
  const fixtures = ctx.clearance.fixtures;
  const lift = door
    ? Math.ceil(fixtures[door.asset]!.mountHeightM![1]) - fixtures[sign.asset]!.mountHeightM![0]
    : 0;
  if (!awning || !mount(sign, 'neon_horiz_', -side, lift)) mount(sign, 'neon_horiz_', -side);
};

const dressUrbanYard = (ctx: DressingCtx, yard: BuildingYard): void => {
  const { alias, position, padElevation: levelY } = yard.entry.placement;
  const [x, , z] = position;
  const flip = hash2d(x, z, 701, 'decimeter') < 0.5 ? 1 : -1;
  const opp = flip === 1 ? -1 : 1;
  const stand = (at: Request['at'], prefix: string, ...anchors: [YardAnchor, Side][]) => {
    const item = street(ctx, at);
    if (!item) return;
    const half = ctx.clearance.fixtures[item.asset]!.half;
    const poses = anchors.flatMap(([key, dir]) => [...anchorPoses(yard, key, half, dir)]);
    const zone = at === 'front' ? 'paved' : 'ground';
    const place = ground(ctx, item, { levelY, optional: true, zone });
    place(prefix + alias, poses, undefined, item.count?.[0]);
  };
  mountUrbanStorefrontSigns(ctx, yard, flip);
  if (ctx.village.dressing !== 'low') {
    stand('front', 'cafe_table_', ['front', flip], ['side', flip]);
    stand('post', 'vending_', ['front', opp], ['side', flip]);
  }
  stand('wall', 'ac_unit_', ['side', flip], ['back', flip]);
  if (ctx.village.dressing === 'high') stand('wall', 'ac_unit_b_', ['back', opp], ['side', opp]);
  stand('back', 'alley_pipes_', ['side', opp], ['back', flip]);
  stand('corner', 'alley_dumpster_', ['back', flip], ['side', opp], ['yard', flip]);
};

const parking = (city: City) => {
  const { ctx } = city;
  const items = zoneItems(ctx, streetZone).filter((it) => it.at === 'parking');
  if (!items.length) return;
  let seq = 0;
  const pitch = ctx.village.dressing === 'high' ? 11.5 : 14.5;
  for (const lane of ctx.lanes) {
    if (lane.targetAlias !== undefined || lane.width < 3.4) continue;
    const slots = items.map((item) => ground(ctx, item, { zone: 'paved', optional: true }));
    for (const { i, s } of samples(city, lane, pitch, pad.vehicle)) {
      const slot = (seq + i) % slots.length;
      const { asset } = items[slot]!;
      const half = ctx.clearance.fixtures[asset]!.half[0];
      slots[slot]!(asset + '_' + ++seq, road.curbPoses(s, lane.width, half, i % 2 ? -1 : 1, true));
    }
  }
};

const dressModernUrban = (ctx: DressingCtx, yards: readonly BuildingYard[]) => {
  const city = { ctx, junctions: urbanJunctions(ctx.village.streetGraph) };
  signals(city);
  // Sparse boulevards reserve tree pits before lamp fallbacks.
  const sparse = ctx.village.dressing === 'low';
  if (sparse) boulevards(city);
  const item = street(ctx, 'pole');
  if (item) {
    lamps(city, item, true);
    lamps(city, item, false);
  }
  if (!sparse) boulevards(city);
  alleys(city);
  if (!sparse) parking(city);
  for (const yard of yards) dressUrbanYard(ctx, yard);
};

/** Height a line is tied at; everything on it hangs between this and head height. */
const ROPE_M = 4.55;

/** Lowest cloth on a line. */
const CLOTH_M = 3.75;

const MAX_REACH_M = 8.5;

const LINE_SPACING_M = 4.5;

const CROWN_CLEAR_M = 4;

/** First wall a level line meets, or nothing if it runs into a window, a roof edge or the open. */
const faceDistance = (entry: Entry, from: Xz, dir: Xz, d: number) => {
  const b = placementBounds(entry.placement);
  const distance = (origin: number, delta: number, min: number) => {
    if (Math.abs(delta) < 1e-8) return -Infinity;
    const u = origin + delta * d - min;
    const boundary = delta > 0 ? Math.floor(u) : Math.ceil(u);
    return (boundary + min - origin) / delta;
  };
  return Math.max(distance(from[0], dir[0], b.minX), distance(from[1], dir[1], b.minZ));
};

const castToWall = (near: readonly Entry[], from: Xz, dir: Xz, level: number) => {
  for (let d = 0; d <= MAX_REACH_M; d += 0.1) {
    const [x, z] = [from[0] + dir[0] * d, from[1] + dir[1] * d];
    for (const entry of near) {
      const tie = buildingAt(entry, x, level + ROPE_M, z);
      if (tie === 'solid') return { distM: faceDistance(entry, from, dir, d), entry };
      if (tie === 'fragile' || buildingAt(entry, x, level + CLOTH_M, z) !== 'open') {
        return null;
      }
    }
  }
  return null;
};

const spanBetween = (a: Xz, b: Xz) => {
  const dx = b[0] - a[0],
    dz = b[1] - a[1];
  const at: Xz = [(a[0] + b[0]) * 0.5, (a[1] + b[1]) * 0.5];
  return { at, facingDeg: (Math.atan2(-dz, dx) * 180) / Math.PI, length: Math.hypot(dx, dz) };
};

type Span = ReturnType<typeof spanBetween>;

const hang = (
  ctx: DressingCtx,
  span: Span,
  item: Request,
  id: string,
  height?: { levelY: number; riseY?: number },
) => {
  const stretchX = span.length / (ctx.clearance.fixtures[item.asset]!.half[0] * 2);
  return mountSite(ctx, item)([span], () => id, { ...height, stretchX, overheadSpan: true });
};

const lineAcross = (ctx: DressingCtx, at: Xz, dir: Xz) => {
  const near = ctx.clearance.buildings(pointBounds(at, MAX_REACH_M));
  if (near.length < 2) return null;
  const level = groundY(ctx.env, at);
  const left = castToWall(near, at, [-dir[0], -dir[1]], level);
  if (!left) return null;
  const right = castToWall(near, at, dir, level);
  if (!right || left.entry === right.entry) return null;
  const span = left.distM + right.distM;
  if (span < 3.6 || span > 13) return null;
  const a: Xz = [at[0] - dir[0] * left.distM, at[1] - dir[1] * left.distM];
  const b: Xz = [at[0] + dir[0] * right.distM, at[1] + dir[1] * right.distM];
  const line = spanBetween(a, b);
  if (groundY(ctx.env, line.at) !== level) return null;
  const trees = ctx.clearance.generatedTrees(expandBounds(segmentBounds(a, b), CROWN_CLEAR_M));
  if (trees.some((t) => distToSegment2d(t.at, a, b) < CROWN_CLEAR_M)) return null;
  return { line, a, owners: [left.entry, right.entry] };
};

const nearLine = (hung: WorldSpatialBins<Xz>, at: Xz, gap: number): boolean =>
  hung.findFirst(pointBounds(at, gap), (h) => Math.hypot(h[0] - at[0], h[1] - at[1]) < gap) !==
  undefined;

const crossing = (lane: DressingCtx['lanes'][number], i: number, turn: number): Xz => {
  const points = lane.points;
  const a = points[Math.max(0, i - 2)]!,
    b = points[Math.min(points.length - 1, i + 2)]!;
  const angle = turn + (Math.abs(b[0] - a[0]) >= Math.abs(b[2] - a[2]) ? Math.PI / 2 : 0);
  return [Math.cos(angle), Math.sin(angle)];
};

const tryLine = (ctx: DressingCtx, hung: WorldSpatialBins<Xz>, at: Xz, dir: Xz, alley: boolean) => {
  const ties = lineAcross(ctx, at, dir);
  if (!ties) return;
  const { line, a, owners } = ties;
  if (nearLine(hung, line.at, LINE_SPACING_M)) return;
  const tags = alley ? owners.flatMap((e) => yardTags(e.placement)) : [];
  const item = zoneItems(ctx, 'overhead', tags, at).find(
    (i) =>
      i.at === 'crossing' &&
      line.length <= (i.reach ?? Infinity) &&
      hash2d(...a, 761, 'decimeter') < (i.chance ?? 1),
  );
  if (!item) return;
  const id = ctx.clearance.fixtures[item.asset]!.kind + '_' + ctx.props.length;
  if (hang(ctx, line, item, id)) hung.addPoint(...line.at, line.at);
};

/** Slings bunting and washing between facing walls, high over every street narrow enough. */
const hangStreetLines = (ctx: DressingCtx): void => {
  if (ctx.village.dressing === 'low') return;
  const hung = new WorldSpatialBins<Xz>(LINE_SPACING_M);
  const streets = ctx.lanes.filter((l) => !l.targetAlias);
  for (const slant of [0, 0.45, -0.45, 0.8, -0.8]) {
    for (const lane of streets) {
      lane.points.forEach(([x, , z], i) => {
        if (nearLine(hung, [x, z], LINE_SPACING_M * 0.5)) return;
        tryLine(ctx, hung, [x, z], crossing(lane, i, slant), lane.rank !== 'avenue');
      });
    }
  }
};

interface AcceptedPole {
  readonly at: Xz;
  readonly y: number;
}

/** Spans an overhead `utility_wire` between two actual accepted neighboring utility poles. */
const mountUtilityWireSpan = (
  ctx: DressingCtx,
  a: AcceptedPole,
  b: AcceptedPole,
  id: string,
): boolean => {
  const dy = b.y - a.y;
  const span = spanBetween(a.at, b.at);
  if (Math.abs(dy) > 1 || span.length < 2) return false;
  const item = zoneItems(ctx, 'overhead', [], a.at).find((i) => i.at === 'cable');
  if (!item || span.length > (item.reach ?? Infinity)) return false;
  return hang(ctx, span, item, id, {
    levelY: (a.y + b.y) / 2,
    riseY: Math.abs(dy) > 1e-4 ? dy : undefined,
  });
};

const towardDeg = (a: Xz, b: Xz) => dirDeg(b[0] - a[0], b[1] - a[1]);

const plaza = (ctx: DressingCtx, at: Request['at'], tags: string[] = []) =>
  zoneItems(ctx, 'plaza', tags).filter((i) => i.at === at);

const placeCenterpiece = (ctx: DressingCtx) => {
  const { center, plazaCenter, mainAxisDeg } = ctx.village;
  if (center === 'none') return;
  const items = plaza(ctx, 'center', [center]);
  const zone = 'center';
  if (items.length === 2) {
    for (const side of [-1, 1]) {
      const rad = ((mainAxisDeg + 90 * side) * Math.PI) / 180;
      const at: Xz = [plazaCenter[0] + Math.sin(rad) * 3.6, plazaCenter[1] + Math.cos(rad) * 3.6];
      const n = side > 0 ? 1 : 2;
      ground(ctx, items[n - 1]!, { zone })('center_stall_' + n, [
        { at, facingDeg: towardDeg(at, plazaCenter) },
      ]);
    }
  } else if (items[0]) {
    const id = 'center_' + ctx.clearance.fixtures[items[0].asset]!.kind;
    ground(ctx, items[0], { zone })(id, [{ at: plazaCenter, facingDeg: mainAxisDeg }]);
  }
};

const withSnap = (p: PropPose) => [p, { ...p, facingDeg: snapCardinalDeg(p.facingDeg) }];

const fillRing = (
  ctx: DressingCtx,
  slot: Request['at'],
  prefix: string,
  n: number,
  turns: number[],
  offsets: number[],
) => {
  const { plazaRadius, plazaCenter, parcels } = ctx.village;
  const face = (at: Xz) => ({ at, facingDeg: towardDeg(at, plazaCenter) });

  const radii = offsets.map((d) => plazaRadius + d);
  const tags = slot === 'row' ? parcels.map((p) => p.districtRole) : [];
  const items =
    slot === 'pole'
      ? zoneItems(ctx, streetZone).filter((item) => item.at === slot)
      : plaza(ctx, slot, tags);
  const places = items.map((item) =>
    ground(ctx, item, { zone: 'paved', optional: slot === 'edge' ? true : undefined }),
  );
  if (!places.length) return;
  const count = items[0]!.count?.[0] ?? n;
  const fixed = slot === 'row' || slot === 'post';
  const stride = fixed ? 2 : 1;
  const divisions = fixed ? 4 : count;
  const cardinal = slot === 'ring' || slot === 'row';
  for (let i = 0; i < count; i++) {
    const cells = turns.flatMap((t) =>
      plazaRing(ctx.village, i * stride + t, divisions, radii, face),
    );
    const poses = cardinal ? cells.flatMap(withSnap) : cells;
    places[i % places.length]!(prefix ? prefix + (i + 1) : items[0]!.asset, poses);
  }
};

export const dressPlaza = (ctx: DressingCtx, trees: readonly VillageTreeSite[]) => {
  const { dressing, theme, propDensity, plazaRadius } = ctx.village;
  const modern = theme.features.street_furniture;
  const { maxSpreadM, pitWidthM } = TREE_SCALE_TIERS.street;
  // Give street crowns priority over lamps on compact rims.
  const defer = modern && dressing !== 'low' && plazaRadius <= 2 * maxSpreadM + pitWidthM;
  const ring = fillRing.bind(null, ctx);
  const density = propDensity ?? { low: 0, medium: 1, high: 2 }[dressing];
  const poles = Math.round(4 + density * 2);
  const lamps = () =>
    ring('pole', 'lantern_plaza_', poles, [0, 0.5, -0.5], [0.6, -0.4, 1.6, 2.6, -1.4, 3.6]);
  if (!defer) lamps();
  if (dressing === 'low') return;
  const slots = dressing === 'high' ? 4 : 2;
  ring('ring', 'bench_plaza_', slots, [0.25, 0.75], [-0.9, -1.6, -2.6, 0.5, 1.5, 2.5]);
  if (!defer) stampVillageTrees(ctx, 'plaza', trees);
  if (modern) ring('edge', 'planter_plaza_', slots, [0.5], [-0.8, 0.2]);
  else {
    ring('post', '', 1, [0.75, 1.75, 2.75, 3.75], [-0.7, 0.3]);
    const rows = dressing === 'high' ? 3 : 1;
    ring('row', 'market_stall_', rows, [0.5, 1.5, 2.5, 3.5], [-1.6, -0.8, 0, 1, 2, 3]);
    if (dressing === 'high') ring('edge', 'planter_plaza_', 4, [0], [-3.2, -2.6, -2]);
  }
  if (defer) {
    stampVillageTrees(ctx, 'plaza', trees);
    lamps();
  }
};

function* beside(at: Xz, [dx, dz]: Xz, half: number, side: number, gateFacing?: number) {
  const gate = gateFacing !== undefined;
  const offsets = gate ? [2, 4, 6, 0] : [0, 1, -1, 2, -2];
  const gaps = gate ? [1, 1.8, 2.6] : [0.8, 1.4, 2.2, 3.2];
  const point = gate
    ? (d: number, r: number): Xz => [at[0] - dx * d - dz * r, at[1] - dz * d + dx * r]
    : (d: number, r: number): Xz => [at[0] - dz * r + d * dx, at[1] + dx * r + d * dz];
  for (const sign of [side, -side])
    for (const d of offsets)
      for (const gap of gaps) {
        const pos = point(d, (half + gap) * sign);
        yield { at: pos, facingDeg: gateFacing ?? towardDeg(pos, at) };
      }
}

const dressGates = (ctx: DressingCtx) => {
  const { streetGraph, dressing, plazaCenter } = ctx.village;
  streetGraph.gates.forEach(({ pos, dir, roadWidth }, i) => {
    const cells = (side: number) =>
      beside(pos, dir, roadWidth / 2, side, towardDeg(plazaCenter, pos));
    const gate = street(ctx, 'gate');
    if (gate) ground(ctx, gate)('signpost_' + (i + 1), cells(1));
    const lamp = street(ctx, 'pole');
    if (dressing === 'high' && lamp) ground(ctx, lamp)('lantern_gate_' + (i + 1), cells(-1));
  });
};

/** Ring poses around a street end, each looking back at the corner it lights. */
const junctionLampPoses = (edge: StreetEdge, at: Xz): readonly PropPose[] => {
  const turn = hash2d(at[0], at[1], 571, 'decimeter') * Math.PI;
  return [edge.width * 0.5 + 0.8, edge.width * 0.5 + 1.8, edge.width + 2, edge.width + 3].flatMap(
    (r) =>
      Array.from({ length: 12 }, (_, i): PropPose => {
        const ang = turn + (i / 12) * Math.PI * 2;
        const spot: Xz = [at[0] + Math.sin(ang) * r, at[1] + Math.cos(ang) * r];
        return { at: spot, facingDeg: towardDeg(spot, at) };
      }),
  );
};

const lightJunctions = (ctx: DressingCtx): void => {
  const { dressing, streetGraph } = ctx.village;
  if (dressing === 'low') return;
  const lamp = street(ctx, 'pole');
  if (!lamp) return;
  const place = ground(ctx, lamp);
  let seq = 0;
  const geometry = groundGeometry(ctx.clearance.fixtures, lamp.asset, 1);
  for (const edge of streetGraph.edges) {
    for (const at of [edge.points[0]!, edge.points.at(-1)!]) {
      const poses = junctionLampPoses(edge, at).filter((pose) => {
        const [x, , z] = ctx.resolver.ground(pose.at, pose.facingDeg, geometry).position;
        return !isLampCovered(ctx.clearance, [x, z]);
      });
      if (poses.length) place('lantern_street_' + ++seq, poses);
    }
  }
};

const lightStreets = (ctx: DressingCtx): void => {
  const lamp = street(ctx, 'pole');
  if (!lamp) return;
  const place = ground(ctx, lamp, { optional: true });
  let seq = 0;
  for (const edge of ctx.village.streetGraph.edges) {
    const pitch = 10 + hash2d(...edge.points[0]!, 587, 'decimeter') * 2;
    const points = edge.points.map(([x, z]) => [x, 0, z] as const);
    sampleLanePoints({ points }, pitch, 0.5).forEach(({ at, dir }, i) => {
      if (isLampCovered(ctx.clearance, at)) return;
      place('lantern_span_' + ++seq, beside(at, dir, edge.width / 2, i % 2 ? -1 : 1));
    });
  }
};

type Piece = Request & { solve: ReturnType<typeof ground> };

const TURN = { front: 0, right: 90, back: 180, left: 270 };

const GAPS = { front: [0.3, 1.5], side: [0.3, 1.9], back: [1.2, 4] } as const;

const face = ({ side }: WallRun) => (side === 'right' || side === 'left' ? 'side' : side);

type WallSite = { ctx: DressingCtx; yard: BuildingYard; run: WallRun; kit: Piece[] };

const standWall = ({ ctx, yard, run }: WallSite, start: number, { asset, blind, solve }: Piece) => {
  const {
    half: [width, depth],
    kind,
  } = ctx.clearance.fixtures[asset]!;
  if (start + 2 * width > run.to || (blind && !run.blind)) return 0;
  const [x, z] = wallOutward(run.side),
    out = run.faceM + depth + 0.05,
    along = start + width;
  const at = yardPoint(yard, x * out + Math.abs(z) * along, z * out + Math.abs(x) * along);
  const { alias, facingDeg } = yard.entry.placement;
  const id = `wall_${kind}_${alias}_${ctx.props.length}`;
  return solve(id, [{ at, facingDeg: facingDeg + TURN[run.side] }]) ? 2 * width : 0;
};

const clutter = (site: WallSite) => {
  const { yard, run, kit } = site;
  const items = kit.filter((i) => i.at === face(run));
  if (!items.length) return;
  const [least, most] = GAPS[face(run)];
  const [x, z] = yardPoint(yard, run.faceM, run.from);
  let turn = Math.floor(hash2d(x, z, 701, 'decimeter') * items.length);
  let along = run.from + hash2d(x, z, 709, 'decimeter') * 0.8;
  while (along < run.to) {
    const wide = firstWallWidth(items, turn++, (item) => standWall(site, along, item));
    along += wide ? wide + least + hash2d(x + along, z, 719, 'decimeter') * (most - least) : 0.5;
  }
};

const seam = (site: WallSite) => {
  const { yard, run, kit } = site;
  const items = kit.filter((i) => i.at === 'seam');
  if (!items.length) return;
  for (let along = run.from; along < run.to; along += 0.95) {
    const [x, z] = yardPoint(yard, along, run.faceM + TURN[run.side]);
    if (hash2d(x, z, 727, 'decimeter') > 0.62) continue;
    const roll = hash2d(x, z, 733, 'decimeter');
    standWall(site, along, items.find((i) => roll < (i.chance ?? 1)) ?? items[0]!);
  }
};

/** Grounds every building: goods, seats and planters against its walls, then moss in the seams. */
const groundWalls = (ctx: DressingCtx, yards: readonly BuildingYard[]): void => {
  if (ctx.village.dressing !== 'high') return;
  const sites = yards.flatMap((yard) => {
    const { placement, structureRef } = yard.entry;
    const options = {
      zone: 'paved',
      optional: true,
      flush: true,
      levelY: placement.padElevation,
    } as const;
    const items = zoneItems(ctx, 'wall_base', yardTags(placement), yardPoint(yard, 0, 0));
    const kit = items.map((i) => ({ ...i, solve: ground(ctx, i, options) }));
    return wallRuns(structureRef, placement.footprint).map((run) => ({ yard, run, ctx, kit }));
  });
  sites.forEach(clutter);
  sites.forEach(seam);
};

const groundAnchor = (at: Request['at']): at is YardAnchor =>
  ['door', 'front', 'side', 'back', 'yard'].includes(at);

function* kitPoses(yard: BuildingYard, anchors: readonly YardAnchor[], half: Xz, flip: 1 | -1) {
  for (const anchor of anchors) yield* anchorPoses(yard, anchor, half, flip);
}

const hangYard = (
  ctx: DressingCtx,
  yard: BuildingYard,
  item: Request | undefined,
  signed = false,
) => {
  if (!item) return false;
  const { placement: p, structureRef } = yard.entry;
  const half = ctx.clearance.fixtures[item.asset]!.half[1];
  const cells = (structureRef ? signMounts(structureRef) : []).map(([x, z]) => ({
    at: yardPoint(yard, x, z + half),
    facingDeg: p.facingDeg,
  }));
  const mount = mountSite(ctx, item, signed && cells.length ? [cells[0]!.at] : []);
  const name = (i: number) =>
    item.at === 'sign' ? 'shop_sign_' + p.alias : `lantern_eave_${p.alias}_${i + 1}`;
  return mount(cells, name, { levelY: p.position[1] }, item.count?.[0]);
};

const hangTradeSign = (ctx: DressingCtx, yard: BuildingYard, items: readonly Request[]) => {
  const sign = items.find((i) => i.at === 'sign');
  if (!sign) return false;
  if (hangYard(ctx, yard, sign)) return true;
  const post = items.find((i) => i.at === 'post');
  if (!post) return false;
  const p = yard.entry.placement;
  const poses = kitPoses(
    yard,
    post.alternatives.filter(groundAnchor),
    ctx.clearance.fixtures[post.asset]!.half,
    1,
  );
  return !!ground(ctx, post, { levelY: p.padElevation })('shop_sign_' + p.alias, poses);
};

const anchorsFor = ({ at, alternatives }: Request) =>
  [at === 'wall' ? 'side' : at === 'corner' ? 'yard' : at, ...alternatives].filter(groundAnchor);

const MEDIUM_ITEMS = 3;

const dressYard = (
  ctx: DressingCtx,
  yard: BuildingYard,
  requests: readonly Request[],
  lit: boolean,
): void => {
  const p = yard.entry.placement;
  const flip = hash2d(p.position[0], p.position[2], 557, 'decimeter') < 0.5 ? -1 : 1;
  const all = requests.filter((r) => groundAnchor(r.at) || r.at === 'wall' || r.at === 'corner');
  const items = ctx.village.dressing === 'high' ? all : all.slice(0, MEDIUM_ITEMS);
  items.forEach((it, i) => {
    if (lit && it.unlit) return;
    if (
      it.chance !== undefined &&
      hash2d(p.position[0], p.position[2], 607 + i, 'decimeter') >= it.chance
    )
      return;
    const { kind, half } = ctx.clearance.fixtures[it.asset]!;
    const poses = kitPoses(yard, anchorsFor(it), half, flip);
    const opts = {
      ownerAlias: p.alias,
      levelY: p.padElevation,
      optional: it.chance ? true : undefined,
    } as const;
    ground(ctx, it, opts)(`${kind}_${p.alias}_${i + 1}`, poses, undefined, it.count?.[0]);
  });
};

/** Gives every building the yard of its trade: props, then its enclosure, then shade. */
const dressYards = (
  ctx: DressingCtx,
  yards: readonly BuildingYard[],
  treeSites: readonly VillageTreeSite[],
): void => {
  if (ctx.village.dressing === 'low') return;
  const sites = yards.map((yard) => {
    const tags = yardTags(yard.entry.placement),
      at = yardPoint(yard, 0, 0);
    const items = zoneItems(ctx, 'yard', tags, at);
    const eave = zoneItems(ctx, 'roof', tags, at).find((i) => i.at === 'eave');
    return { yard, items, eave, signed: hangTradeSign(ctx, yard, items) };
  });
  for (const { yard, items, eave, signed } of sites)
    dressYard(ctx, yard, items, hangYard(ctx, yard, eave, signed));
  const enclosed = yards.filter((y) =>
    zoneItems(ctx, 'enclosure', yardTags(y.entry.placement)).some((i) => i.at === 'corner'),
  );
  for (const y of enclosed) encloseYard(ctx, y);
  stampVillageTrees(ctx, 'yard', treeSites, yards);
  for (const y of enclosed) plantYardCorners(ctx, y);
};

const CORNER_OFFSETS: readonly Xz[] = [
  [1.7, 1.7],
  [3, 1.7],
  [1.7, 3],
  [1.7, -1.6],
  [-1.6, 1.7],
  [-1.2, -1.2],
];

const plantYardCorners = (ctx: DressingCtx, yard: BuildingYard): void => {
  if (!ctx.trees.shrubs) return;
  const bushes = zoneItems(ctx, 'enclosure').filter((i) => i.at === 'shrub');
  if (!bushes.length) return;
  const stands = bushes.map((item) => ground(ctx, item));
  const { lot, entry } = yard;
  [lot.minX, lot.maxX].forEach((edge, i) => {
    const inward = i === 0 ? 1 : -1;
    const at = yardPoint(yard, edge, lot.backZ);
    if (hash2d(at[0], at[1], 593, 'decimeter') < 0.4) return;
    const cells = CORNER_OFFSETS.map(([x, z]) => ({
      at: yardPoint(yard, edge + x * inward, lot.backZ + z),
      facingDeg: 0,
    }));
    const bush = stands[Math.floor(hash2d(...at, 601, 'decimeter') * stands.length)]!;
    bush(`bush_${entry.placement.alias}_${i + 1}`, cells);
  });
};
/** The catalog species a world imports: every tree a village plants must resolve to one. */
export interface VillageTreeScope {
  readonly growth: import('../flora').Growth;
  readonly available: readonly TreeSpeciesId[];
  /** True when the world imports the `shrub_hedge` natural family villages plant from. */
  readonly shrubs: boolean;
  readonly file: string;
}

/**
 * Fails closed with the world tree `world.import` diagnostic, at the settlement, when the
 * world does not import the species a village plants: tree stamping would place nothing.
 */
const assertVillageTree = (
  village: Pick<PlannedVillage, 'name' | 'span'>,
  trees: VillageTreeScope,
  asset: TreeSpeciesId,
): void => {
  if (trees.growth.species[asset]!.tier === forestTier) {
    failTreeUse(
      {
        expected: `village ${village.name} asset ${asset} to have a street or courtyard tier`,
        actual: 'forest tree in settlement',
      },
      village.span,
      trees.file,
    );
  }
  const use = { kind: 'village', name: village.name, asset, biomes: [] } as const;
  const resolved = resolveTreeUse(trees.growth, use, trees.available);
  if (resolved && 'diagnostic' in resolved)
    failTreeUse(resolved.diagnostic, village.span, trees.file);
};

const ASPHALT_SURFACE = surfaceIndexOf('asphalt');

const URBAN_TRAVEL_SURFACES: ReadonlySet<number> = new Set([
  URBAN_ROAD_SURFACE_CODES.asphaltLaneDashed,
  URBAN_ROAD_SURFACE_CODES.asphaltLaneDashedX,
  URBAN_ROAD_SURFACE_CODES.asphaltCrosswalk,
  URBAN_ROAD_SURFACE_CODES.asphaltCrosswalkX,
  URBAN_ROAD_SURFACE_CODES.laneSolid,
  URBAN_ROAD_SURFACE_CODES.stopBar,
  URBAN_ROAD_SURFACE_CODES.manholeCover,
]);

/** True when a heightfield cell belongs to an urban motor carriageway. */
const isUrbanRoadwayCell = (
  env: Pick<VillageTerrainEnv, 'roadSurface' | 'roadMask'>,
  idx: number,
): boolean => {
  const surface = env.roadSurface[idx]!;
  return (
    URBAN_TRAVEL_SURFACES.has(surface) ||
    (surface === ASPHALT_SURFACE && env.roadMask[idx]! >= 0.88)
  );
};

/** Atomically stamps a street tree's grate pit cell when clear of urban motor carriageways. */
export const markStreetTreeGrateCell = (
  env: Pick<VillageTerrainEnv, 'gridSize' | 'size' | 'cellSize' | 'roadSurface' | 'roadMask'>,
  at: Xz,
): void => {
  const idx = gridCellIndex(env, ...at);
  if (isUrbanRoadwayCell(env, idx)) return;
  env.roadMask[idx] = Math.max(env.roadMask[idx]!, 0.82);
  env.roadSurface[idx] = URBAN_ROAD_SURFACE_CODES.treeGrate;
};

interface StreetTreeTerrainView {
  readonly gridSize: number;
  readonly size: number;
  readonly chunkSize: number;
  readonly cellSize: number;
  readonly seaLevel: number;
  readonly heights: Float32Array;
  readonly riverMask: Float32Array;
  readonly waterLevel: Float32Array;
  readonly roadMask: Float32Array;
  readonly roadSurface: Uint8Array;
}

interface StreetTreeCheckEnv {
  readonly growth: Growth;
  readonly fixtures: FixtureCatalog;
  readonly settlements: readonly WorldCompiledSettlement[];
  readonly roads: readonly WorldCompiledRoad[];
  readonly poiViolation?: ReturnType<typeof indexPoiObstacles>;
  readonly excludePoiId?: number;
  readonly terrain?: StreetTreeTerrainView;
  readonly groundY?: number;
}

const isStreetTerrainCellBlocked = (terrain: StreetTreeTerrainView, idx: number): string | null => {
  const ground = Math.round(terrain.heights[idx]!);
  if (
    ground <= terrain.seaLevel ||
    terrain.riverMask[idx]! >= 0.12 ||
    terrain.waterLevel[idx]! >= ground - 0.1
  ) {
    return 'water';
  }
  return isUrbanRoadwayCell(terrain, idx) ? 'urban roadway' : null;
};

const checkStreetPitTerrain = (
  at: Xz,
  pit: PlacementBox,
  terrain: StreetTreeTerrainView,
): string | null => {
  const b = placementBounds(pit);
  const half = terrain.size * 0.5;
  const limit = half - 2;
  if (b.minX < -limit || b.maxX >= limit || b.minZ < -limit || b.maxZ >= limit) {
    return 'pit out of bounds';
  }
  const centreHit = isStreetTerrainCellBlocked(terrain, gridCellIndex(terrain, ...at));
  if (centreHit) return centreHit;
  for (const { idx } of intersectingCells(terrain, pit)) {
    const hit = isStreetTerrainCellBlocked(terrain, idx);
    if (hit) return hit;
  }
  return null;
};

/** Checks that an authored street-tree planting elevation matches its final ground column. */
const checkStreetPlantingElevation = (
  rawAt: Xz,
  groundY: number,
  terrain: StreetTreeTerrainView,
): 'planting elevation' | null => {
  const expectedY = columnLevel(terrain, ...blockCentre(terrain, rawAt));
  return groundY === expectedY ? null : 'planting elevation';
};

interface TreeSite {
  readonly at: Xz;
  readonly crown: PlacementBox;
  readonly pit: PlacementBox;
  readonly paddedCrown: PlacementBox;
  readonly paddedPit: PlacementBox;
}

type Checks = WorldBoundsIndex<(site: TreeSite) => string | null>;

type Village = NonNullable<WorldCompiledSettlement['village']>;

const indexMasonry = (checks: Checks, v: Village) => {
  const reach = TREE_SCALE_TIERS.street.pitWidthM * 0.5 + 0.3;
  for (const t of v.fortification?.towers ?? []) {
    checks.add(radiusBounds(...t.pos, t.radius), ({ at }) =>
      Math.hypot(at[0] - t.pos[0], at[1] - t.pos[1]) < t.radius + reach ? 'tower masonry' : null,
    );
  }
  for (const w of v.fortification?.wallSegments ?? []) {
    const half = w.thickness * 0.5;
    checks.add(expandBounds(segmentBounds(w.start, w.end), half), ({ at }) =>
      distToSegment2d(at, w.start, w.end) < half + reach ? 'wall masonry' : null,
    );
  }
  for (const w of v.retainingWalls ?? []) {
    checks.add(segmentBounds(w.start, w.end), ({ at }) =>
      distToSegment2d(at, w.start, w.end) < reach ? 'retaining wall' : null,
    );
  }
};

const indexLanes = (checks: Checks, v: Village) => {
  for (const lane of v.lanes) {
    const margin = pathHalfClearance(lane.width);
    const carriageway = lane.targetAlias === undefined;
    const reason = carriageway ? 'lane carriageway' : 'door approach';
    for (let i = 1; i < lane.points.length; i++) {
      const a = lane.points[i - 1]!,
        b = lane.points[i]!;
      const start: Xz = [a[0], a[2]],
        end: Xz = [b[0], b[2]];
      checks.add(expandBounds(segmentBounds(start, end), margin), ({ crown, pit }) => {
        if (distSegmentToPlacementBox(carriageway ? crown : pit, start, end) < margin)
          return reason;
        return null;
      });
    }
  }
};

const indexSettlement = (
  checks: Checks,
  s: WorldCompiledSettlement,
  fixtures: FixtureCatalog,
  growth: Growth,
) => {
  for (const b of s.placements)
    checks.add(placementBounds(b), ({ crown }) =>
      placementsOverlap(crown, b) ? 'building facade' : null,
    );
  const v = s.village;
  if (!v) return;
  indexLanes(checks, v);
  indexMasonry(checks, v);
  for (const prop of v.props) {
    const shape = streetObstacleShape(prop, fixtures, growth);
    if (!shape) continue;
    const bounds =
      shape.kind === 'fixture'
        ? placementBounds(shape.box)
        : radiusBounds(...shape.at, shape.species.maxSpreadM / 2);
    checks.add(bounds, ({ at, crown, paddedCrown, paddedPit }) =>
      obstacleStreetViolation(at, crown, paddedCrown, paddedPit, shape),
    );
  }
};

const bySettlement = new WeakMap<
  readonly WorldCompiledSettlement[],
  WeakMap<FixtureCatalog, { growth: Growth; checks: Checks }>
>();

// Insertion order encodes settlement, feature and prop rejection priority across all tiers.
const settlementChecks = (
  settlements: readonly WorldCompiledSettlement[],
  fixtures: FixtureCatalog,
  growth: Growth,
): Checks => {
  const catalogs =
    bySettlement.get(settlements) ??
    new WeakMap<FixtureCatalog, { growth: Growth; checks: Checks }>();
  const cached = catalogs.get(fixtures);
  if (cached?.growth === growth) return cached.checks;
  const checks: Checks = new WorldBoundsIndex();
  for (const settlement of settlements) indexSettlement(checks, settlement, fixtures, growth);
  catalogs.set(fixtures, { checks, growth });
  bySettlement.set(settlements, catalogs);
  return checks;
};

const terrainStreetViolation = (
  at: Xz,
  pit: PlacementBox,
  terrain: StreetTreeTerrainView | undefined,
  groundY: number | undefined,
): string | null => {
  if (!terrain) return null;
  if (groundY !== undefined) {
    const yHit = checkStreetPlantingElevation(at, groundY, terrain);
    if (yHit) return yHit;
  }
  return checkStreetPitTerrain(at, pit, terrain);
};

const staticViolation = (site: TreeSite, env: StreetTreeCheckEnv): string | null => {
  const bounds = placementBounds(site.paddedCrown);
  for (const {
    value: { road, a, b },
  } of roadClearanceIndex(env.roads).query(bounds)) {
    if (road.routeKind === 'ferry' || road.points.length < 2) continue;
    if (
      distSegmentToPlacementBox(site.crown, [a[0], a[2]], [b[0], b[2]]) <
      pathHalfClearance(road.width)
    )
      return 'road carriageway';
  }
  const checks = settlementChecks(env.settlements, env.fixtures, env.growth);
  for (const { value: check } of checks.query(bounds)) {
    const hit = check(site);
    if (hit) return hit;
  }
  return null;
};

/**
 * Single SSOT street-tier crown and grate-pit clearance check shared by authored POI validation,
 * scatter policy, and audits. Returns the first violated requirement or `null` when clear.
 */
export const streetTreeSiteViolation = (rawAt: Xz, env: StreetTreeCheckEnv): string | null => {
  const at = rawAt;
  const crown = streetCrownBox(at);
  const paddedCrown = growPlacementBox(crown, PROP_GAP_M);
  const pit = streetPitBox(at);
  const paddedPit = growPlacementBox(pit, PROP_GAP_M);
  return (
    terrainStreetViolation(at, pit, env.terrain, env.groundY) ??
    staticViolation({ at, crown, paddedCrown, pit, paddedPit }, env) ??
    env.poiViolation?.(at, env.excludePoiId) ??
    null
  );
};

/** Collects snapped XZ centres of every fixed street-tier tree (settlement dressing + POIs). */
const fixedStreetTreeCentres = (
  growth: Growth,
  grid: ColumnGrid,
  settlements: readonly WorldCompiledSettlement[],
  pois: readonly StreetTreeObstacle[],
): readonly Xz[] => {
  const out: Xz[] = [];
  const add = ({ asset, position: [x, , z] }: StreetTreeObstacle) => {
    if (isStreetTreeAsset(growth, asset)) out.push(placementCenter(grid, [x, z], [1, 1], 0));
  };
  for (const s of settlements) {
    for (const p of s.village?.props ?? []) add(p);
  }
  for (const p of pois) add(p);
  return out;
};

const streetTreeScatterExclusion = (
  at: Xz,
  env: StreetTreeCheckEnv,
): 'street crown intersects settlement' | 'street crown clearance' | null => {
  if (
    hitsSettlementFootprint(at[0], at[1], TREE_SCALE_TIERS.street.maxSpreadM * 0.5, env.settlements)
  ) {
    return 'street crown intersects settlement';
  }
  return streetTreeSiteViolation(at, env) ? 'street crown clearance' : null;
};

/** Shares one fixed-obstacle index across the rules of an immutable scatter environment. */
export const createStreetScatterExclusion = (
  settlements: readonly WorldCompiledSettlement[],
  roads: readonly WorldCompiledRoad[],
  pois: readonly StreetTreeObstacle[],
  fixtures: FixtureCatalog,
  growth: Growth,
  grid: ColumnGrid,
) => {
  const fixedTrees = createLazyValue(() => {
    const index = createStreetTreePointBins(fixtures, growth);
    for (const at of fixedStreetTreeCentres(growth, grid, settlements, pois)) index.add(at);
    return index;
  });
  const site = {
    settlements,
    roads,
    poiViolation: indexPoiObstacles(pois, fixtures, growth),
    fixtures,
    growth,
  };
  return (asset: string, wx: number, wz: number, maxScale: number) => {
    if (isStreetTreeAsset(growth, asset)) {
      return streetTreeScatterExclusion([wx, wz], site);
    }
    const candidate: StreetTreeObstacle = { asset, position: [wx, 0, wz], scale: maxScale };
    return fixedTrees().hits(candidate) ? 'street crown clearance' : null;
  };
};

/** The three settlement space kinds governed by the village tree density contract. */
export type VillageTreeSpaceKind = 'plaza' | 'alley' | 'yard';

type VillageTreeDensityRule = SettlementTheme['yard_trees'];

const ALLEY_MIN_CLEAR_WIDTH_M = 2.5;

const ALLEY_RANKS: ReadonlySet<string> = new Set(['alley', 'stepped_alley', 'secondary']);

type Pool = readonly TreeSpeciesMeta[];

interface VillageTreeSite {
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
  let total = 0;
  for (const { min, below, weight } of id.yardWeights) {
    if (elevation >= (min ?? -Infinity) && elevation < (below ?? Infinity)) total += weight;
  }
  return total + 0.25;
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
  const roll = hash2d(px + index * 7, pz - index * 11, seed + 577, 'decimeter');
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
  const max = plan.theme.plaza_trees.counts[1];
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
  const firstSide: 1 | -1 = hash2d(x0, z0, seed + 613, 'decimeter') < 0.5 ? 1 : -1;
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
  const density = plan.theme.alley_trees;
  if (density.counts[1] <= 0) return [];
  const eligible = plan.streetGraph.edges.filter(
    (e) => ALLEY_RANKS.has(e.rank) && e.width >= ALLEY_MIN_CLEAR_WIDTH_M,
  );
  const sites: VillageTreeSite[] = [];
  eligible.slice(0, density.counts[1]).forEach((edge, i) => {
    const spots = alleyBaySpots(edge, seed + i);
    if (spots.length === 0) return;
    const [x0, z0] = edge.points[0]!;
    const asset = pickSpecies(
      pool,
      plan.plazaElevation,
      available,
      hash2d(x0, z0, seed + 619 + i, 'decimeter'),
    );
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
    const roll = hash2d(x + k * 5, z - k * 3, seed + 569, 'decimeter');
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
  if (plan.theme.yard_trees.counts[1] <= 0) return [];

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
 * and yards according to `theme tree density` and theme/biome-appropriate `species records`.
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
  if (placed >= density.counts[1]) return 'stop';
  if (placed < density.counts[0] || area <= 0) return 'stamp';
  const cov = canopyArea / area;
  if (cov < density.coverage[0]) return 'stamp';
  if (cov >= targetCov) return 'stop';
  return (canopyArea + extra) / area > density.coverage[1] ? 'skip' : 'stamp';
};

/** Stamps planned sites for one space kind through `propSite.placeTree` within `theme tree density`. */
const stampVillageTrees = (
  ctx: DressingCtx,
  space: VillageTreeSpaceKind,
  sites: readonly VillageTreeSite[],
  yards?: readonly BuildingYard[],
): void => {
  if (ctx.village.dressing === 'low') return;
  const density = ctx.village.theme[`${space}_trees`];
  const area = spaceAreaFor(ctx, space, yards);
  const [minCov, maxCov] = density.coverage;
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
export const BENCH_SEAT = { voxelM: 0.1, layer: 4 } as const;

const groundY = (env: VillageTerrainEnv, [x, z]: Xz): number =>
  columnLevel(env, ...blockCentre(env, [x, z]));

const isBoxInBounds = (env: VillageTerrainEnv, box: PlacementBox, edgeMargin = 2): boolean => {
  const b = placementBounds(box);
  const limit = env.size * 0.5 - edgeMargin;
  return b.minX >= -limit && b.maxX < limit && b.minZ >= -limit && b.maxZ < limit;
};

const FLUSH_SAMPLE_M = 0.3;

/** Points covering a prop's ground, close enough together that no block fits between them. */
const groundSamples = (box: PlacementBox): readonly Xz[] => {
  const [w, d] = box.footprint;
  const [nx, nz] = [Math.ceil(w / FLUSH_SAMPLE_M), Math.ceil(d / FLUSH_SAMPLE_M)];
  return Array.from({ length: (nx + 1) * (nz + 1) }, (_, i): Xz => {
    const local = [(i % (nx + 1)) / nx - 0.5, Math.floor(i / (nx + 1)) / nz - 0.5] as const;
    const [x, , z] = placementWorldPoint(box, [local[0] * w, 0, local[1] * d]);
    return [x, z];
  });
};

const overlappingBuildings = (ctx: DressingCtx, box: PlacementBox) =>
  ctx.clearance.buildings(placementBounds(box)).filter((e) => placementsOverlap(box, e.placement));

const hitsBuilding = (ctx: DressingCtx, box: PlacementBox, flush: boolean): boolean => {
  if (!flush) {
    const solid = growPlacementBox(box, WALL_GAP_M);
    return ctx.clearance
      .buildings(placementBounds(solid))
      .some((e) => placementsOverlap(solid, e.placement));
  }
  const near = overlappingBuildings(ctx, box);
  return (
    near.length > 0 && groundSamples(box).some((p) => !near.every((e) => isUnbuiltGround(e, p)))
  );
};

const hitsMasonry = (ctx: DressingCtx, box: PlacementBox, flush: boolean): boolean => {
  if (hitsBuilding(ctx, box, flush)) return true;
  const at: Xz = [box.position[0], box.position[2]];
  const reach = Math.max(box.footprint[0], box.footprint[1]) * 0.5 + 0.3;
  const bounds = pointBounds(at, reach);
  return (
    ctx.clearance
      .towers(bounds)
      .some((t) => Math.hypot(at[0] - t.pos[0], at[1] - t.pos[1]) < t.radius + reach) ||
    ctx.clearance
      .walls(bounds)
      .some((w) => distToSegment2d(at, w.start, w.end) < w.thickness * 0.5 + reach) ||
    ctx.clearance.retaining(bounds).some((w) => distToSegment2d(at, w.start, w.end) < reach)
  );
};

const isCellSuitable = (
  ctx: DressingCtx,
  cell: GridCellHit,
  zone: PropZone,
  levelY: number,
  checkUrban: boolean,
): boolean => {
  if (isCellWet(ctx.env, cell.idx)) return false;
  if (Math.abs(Math.round(ctx.env.heights[cell.idx]!) - levelY) > MAX_PROP_STEP_M) return false;
  const use = ctx.landUse.sample(cell.cx, cell.cz);
  if (use === 'water' || use === 'wild') return false;
  if (zone === 'center') return true;
  if (checkUrban && isUrbanRoadwayCell(ctx.env, cell.idx)) return false;
  return zone === 'paved' || use !== 'village_plaza';
};

const hasSuitableCells = (
  env: VillageTerrainEnv,
  box: PlacementBox,
  isSuitable: (cell: GridCellHit) => boolean,
): boolean => {
  let found = false;
  for (const cell of intersectingCells(env, box)) {
    if (!isSuitable(cell)) return false;
    found = true;
  }
  return found;
};

const isGroundSuitable = (
  ctx: DressingCtx,
  box: PlacementBox,
  zone: PropZone,
  levelY: number,
): boolean => {
  if (!isBoxInBounds(ctx.env, box, 2)) return false;
  const checkUrban = ctx.village.theme.features.dense_sites && zone !== 'center';
  if (!hasSuitableCells(ctx.env, box, (c) => isCellSuitable(ctx, c, zone, levelY, checkUrban))) {
    return false;
  }
  return zone === 'center' || !boxHitsPath(ctx.clearance, box, true);
};

/** The one clearance test for everything a settlement is dressed with. */
const isSiteClear = (
  ctx: DressingCtx,
  box: PlacementBox,
  zone: PropZone,
  levelY: number,
  gapM = PROP_GAP_M,
  flush = false,
): boolean => {
  if (ctx.clearance.protectedBoxes(box).some((k) => placementsOverlap(box, k))) return false;
  const expanded = growPlacementBox(box, gapM);
  return (
    !ctx.clearance.ground(expanded).some((b) => placementsOverlap(expanded, b)) &&
    !hitsMasonry(ctx, box, flush) &&
    isGroundSuitable(ctx, box, zone, levelY)
  );
};

const hitsMountedMasonry = (ctx: DressingCtx, box: PlacementBox, minY: number): boolean => {
  const gap = 0.1;
  const bounds = expandBounds(placementBounds(box), gap);
  return (
    ctx.clearance
      .towers(bounds)
      .some((t) => distToPlacementBox(box, t.pos[0], t.pos[1]) < t.radius + gap) ||
    ctx.clearance
      .walls(bounds)
      .some((w) => distSegmentToPlacementBox(box, w.start, w.end) < w.thickness * 0.5 + gap) ||
    ctx.clearance
      .retaining(bounds)
      .some(
        (w) =>
          w.topY > minY && distSegmentToPlacementBox(box, w.start, w.end) < w.thickness * 0.5 + gap,
      )
  );
};

const hitsKeepClearAtHeight = (ctx: DressingCtx, box: PlacementBox, minY: number): boolean =>
  ctx.clearance.protectedBoxes(box).some((k) => {
    if (!placementsOverlap(box, k)) return false;
    const floorY = groundY(ctx.env, [k.position[0], k.position[2]]);
    return minY < floorY + DOORWAY_CLEAR_M;
  });

const isMountSiteClear = (
  ctx: DressingCtx,
  box: PlacementBox,
  minY: number,
  overheadSpan: boolean,
): boolean => {
  if (!isBoxInBounds(ctx.env, box, 2)) return false;
  if (!overheadSpan) {
    if (boxHitsPath(ctx.clearance, box, false)) return false;
    if (
      !hasSuitableCells(
        ctx.env,
        box,
        ({ idx }) => !isCellWet(ctx.env, idx) && !isUrbanRoadwayCell(ctx.env, idx),
      )
    ) {
      return false;
    }
  }
  if (hitsKeepClearAtHeight(ctx, box, minY) || hitsMountedMasonry(ctx, box, minY)) {
    return false;
  }
  return true;
};

const count = (ctx: DressingCtx, kind: string, placed: boolean): void => {
  const row = ctx.tally.get(kind) ?? { requested: 0, placed: 0 };
  row.requested += 1;
  if (placed) row.placed += 1;
  ctx.tally.set(kind, row);
};

const pushProp = (
  ctx: DressingCtx,
  prop: Omit<WorldVillageProp, 'position' | 'scale'>,
  box: PlacementBox,
  scale = 1,
): boolean => {
  const geometry = groundGeometry(ctx.clearance.fixtures, prop.asset, scale);
  if (ctx.resolver.reserveAsset(prop.id, prop.asset, box, geometry, scale)) return false;
  ctx.clearance.recordGround(contactBox(box, geometry), {
    ...prop,
    position: box.position,
    scale,
  });
  return true;
};

const propOwnership = ({ ownerAlias, farmDressing }: PropRequest) => ({
  ...(ownerAlias !== undefined ? { ownerAlias } : {}),
  ...(farmDressing ? { farmDressing } : {}),
});

/** Stands a requested prop on the first clear pose and records whether it found one. */
const placeProp = (
  ctx: DressingCtx,
  req: PropRequest,
  poses: Iterable<PropPose>,
): PropPose | null => {
  const { kind, emitsLight } = ctx.clearance.fixtures[req.asset]!;
  if (ctx.clearance.fixtures[req.asset]!.hangs) return null;
  const geometry = groundGeometry(ctx.clearance.fixtures, req.asset, req.scale ?? 1);
  const extras = {
    ...propOwnership(req),
    ...(emitsLight ? { emitsLight } : {}),
  };
  for (const pose of poses) {
    const facingDeg = ((pose.facingDeg % 360) + 360) % 360;
    const box = ctx.resolver.ground(pose.at, facingDeg, geometry);
    const contact = contactBox(box, geometry);
    const levelY = req.levelY ?? contact.position[1];
    const gapM = req.joins ? JOINT_GAP_M : PROP_GAP_M;
    if (!isSiteClear(ctx, contact, req.zone ?? 'ground', levelY, gapM, req.flush)) continue;
    if (crowdsDressing(ctx, req.asset, contact)) continue;
    if (
      !pushProp(
        ctx,
        {
          id: req.id,
          kind,
          asset: req.asset,
          facingDeg: box.facingDeg,
          ...extras,
        },
        box,
        req.scale,
      )
    )
      continue;
    count(ctx, kind, true);
    return { at: [contact.position[0], contact.position[2]], facingDeg };
  }
  if (!req.optional) count(ctx, kind, false);
  return null;
};

type MountRequest = Pick<PropRequest, 'id' | 'asset' | 'levelY'> &
  Pick<WorldVillageProp, 'stretchX' | 'riseY'>;

/** Checks full footprint and height-aware doorway/masonry clearance before mounting a hanging prop. */
const tryMountProp = (
  ctx: DressingCtx,
  req: MountRequest & { readonly overheadSpan?: true },
  pose: PropPose,
): boolean => {
  const spec = ctx.clearance.fixtures[req.asset]!;
  const levelY = req.levelY ?? groundY(ctx.env, pose.at);
  const box: PlacementBox = {
    position: [pose.at[0], 0, pose.at[1]],
    facingDeg: ((pose.facingDeg % 360) + 360) % 360,
    footprint: [spec.half[0] * 2 * (req.stretchX ?? 1), spec.half[1] * 2],
  };
  const [lo] = spec.mountHeightM ?? [0, 0];
  const halfRise = Math.abs(req.riseY ?? 0) * 0.5;
  if (!isMountSiteClear(ctx, box, levelY - halfRise + lo, req.overheadSpan === true)) return false;
  const { at, facingDeg } = pose;
  const [dx, , dz] = mountOffset(
    groundGeometry(ctx.clearance.fixtures, req.asset, 1),
    box.facingDeg,
    req.stretchX,
  );
  const { kind, emitsLight } = ctx.clearance.fixtures[req.asset]!;
  const prop: WorldVillageProp = {
    id: req.id,
    kind,
    asset: req.asset,
    position: [at[0] - dx, levelY, at[1] - dz],
    facingDeg: ((facingDeg % 360) + 360) % 360,
    scale: 1,
    ...(req.stretchX ? { stretchX: req.stretchX } : {}),
    ...(req.riseY ? { riseY: req.riseY } : {}),
    ...(emitsLight ? { emitsLight } : {}),
  };
  if (reserveFixture(ctx.resolver, ctx.clearance.fixtures, prop, prop.id)) return false;
  ctx.clearance.recordMount(prop);
  count(ctx, kind, true);
  return true;
};

interface PlantRequest extends Pick<WorldVillageProp, 'id' | 'kind' | 'asset' | 'farmDressing'> {
  /** A hedge runs along this heading; a bush is round. */
  readonly alongDeg?: number;
}

/** Plants a bush or hedge length, three blocks across, on the first spot with free ground. */
const placePlant = (
  ctx: DressingCtx,
  { alongDeg, ...plant }: PlantRequest,
  spots: Iterable<Xz>,
): PropPose | null => {
  const facingDeg = alongDeg ?? 0;
  const footprint: Xz = alongDeg === undefined ? [2.2, 2.2] : [2.8, 1];
  for (const spot of spots) {
    const [x, z] = blockCentre(ctx.env, spot);
    const box: PlacementBox = { position: [x, groundY(ctx.env, [x, z]), z], facingDeg, footprint };
    if (!isSiteClear(ctx, box, 'ground', groundY(ctx.env, [x, z]))) continue;
    if (!pushProp(ctx, { ...plant, facingDeg }, box)) continue;
    count(ctx, plant.kind, true);
    return { at: [x, z], facingDeg };
  }
  return null;
};

const crowdsDressing = (ctx: DressingCtx, asset: string, box: PlacementBox): boolean =>
  crowdsFixture(ctx.clearance, asset, [box.position[0], box.position[2]]) ||
  (blocksStreetCrown(ctx.clearance.fixtures[asset]!, 1) &&
    lampCrowdsTree(ctx.clearance, box, PROP_GAP_M));

const placeTree = (ctx: DressingCtx, req: TreeRequest, spots: Iterable<Xz>): Xz | null => {
  assertVillageTree(ctx.village, ctx.trees, req.asset);
  const ownership = req.farmDressing ? { farmDressing: req.farmDressing } : {};
  const street = ctx.trees.growth.species[req.asset]!.tier === streetZone;
  for (const spot of spots) {
    const [x, z] = blockCentre(ctx.env, spot);
    const width = street ? TREE_SCALE_TIERS.street.pitWidthM : 1;
    const box: PlacementBox = {
      position: [x, groundY(ctx.env, [x, z]), z],
      facingDeg: 0,
      footprint: [width, width],
    };
    const crowded = treeCrownBlocked(ctx.clearance, [x, z], req.asset, PROP_GAP_M);
    if (crowded || !isSiteClear(ctx, box, req.zone ?? 'ground', groundY(ctx.env, [x, z]))) continue;
    if (
      !pushProp(
        ctx,
        { id: req.id, kind: 'tree', asset: req.asset, facingDeg: 0, ...ownership },
        box,
      )
    )
      continue;
    if (street) markStreetTreeGrateCell(ctx.env, [x, z]);
    count(ctx, 'tree', true);
    return [x, z];
  }
  if (!req.optional) count(ctx, 'tree', false);
  return null;
};

const firstWallWidth = <T>(
  choices: readonly T[],
  turn: number,
  attempt: (asset: T) => number,
): number => {
  for (let i = 0; i < choices.length; i += 1) {
    const width = attempt(choices[(turn + i) % choices.length]!);
    if (width) return width;
  }
  return 0;
};

/** Ground a yard prop can be asked to stand on, in the building's own frame. */
type YardAnchor = 'door' | 'front' | 'side' | 'back' | 'yard';

/** Open ground of one building: its lot outline around its walls, front on local +Z. */
interface BuildingYard {
  readonly entry: PlannedPlacementEntry;
  readonly parcel: WorldCompiledParcel | undefined;
  readonly wall: { readonly x: number; readonly z: number };
  readonly doorX: number;
  /** Lot sides and rear in local metres; the front line is the street's. */
  readonly lot: { readonly minX: number; readonly maxX: number; readonly backZ: number };
}

const WALL_OFFSET_M = 0.25;

const SLIDE_M = 0.5;

const yardPoint = (yard: BuildingYard, x: number, z: number): Xz => {
  const [wx, , wz] = placementWorldPoint(yard.entry.placement, [x, 0, z]);
  return [wx, wz];
};

const parcelMapFor = (parcels: readonly WorldCompiledParcel[]) => {
  const index = new Map<string, WorldCompiledParcel>();
  for (const parcel of parcels) {
    const { id } = parcel;
    if (!index.has(id)) index.set(id, parcel);
  }
  return index;
};

const villageYards = (village: PlannedVillage): readonly BuildingYard[] => {
  const parcels = parcelMapFor(village.parcels);
  return village.entries.map((entry) =>
    buildingYard(entry, entry.parcelId === undefined ? undefined : parcels.get(entry.parcelId)),
  );
};

/** A building without a cut lot keeps the yard its site specifies. */
const buildingYard = (
  entry: PlannedPlacementEntry,
  parcel: WorldCompiledParcel | undefined,
): BuildingYard => {
  const p = entry.placement;
  const [hw, hd] = [p.footprint[0] * 0.5, p.footprint[1] * 0.5];
  const [doorX] = placementLocalOffset(p, entry.doorThreshold[0], entry.doorThreshold[1]);
  const prof = siteProfile(p.building);
  if (!parcel) {
    return {
      entry,
      parcel,
      wall: { x: hw, z: hd },
      doorX,
      lot: {
        minX: -hw - prof.side_yard_m,
        maxX: hw + prof.side_yard_m,
        backZ: -hd - prof.back_yard_m,
      },
    };
  }
  const [cx, cz] = placementLocalOffset(p, parcel.center[0], parcel.center[1]);
  return {
    entry,
    parcel,
    wall: { x: hw, z: hd },
    doorX,
    lot: {
      minX: cx - parcel.width * 0.5,
      maxX: cx + parcel.width * 0.5,
      backZ: cz - parcel.depth * 0.5,
    },
  };
};

/** Doorway strip kept open so a path, a person and the door leaf all fit. */
const doorwayBox = (yard: BuildingYard): PlacementBox => {
  const [x, z] = yardPoint(yard, yard.doorX, yard.wall.z + 1.25);
  return {
    position: [x, 0, z],
    facingDeg: yard.entry.placement.facingDeg,
    footprint: [1.3, 2.5],
  };
};

function* slide(from: number, to: number): Iterable<number> {
  const n = Math.floor(Math.abs(to - from) / SLIDE_M);
  const step = Math.sign(to - from) * SLIDE_M;
  for (let i = 0; i <= n; i++) yield from + step * i;
}

type LocalPose = readonly [x: number, z: number, turnDeg: number];

const doorPoses = (y: BuildingYard, [hw, hd]: Xz): readonly LocalPose[] =>
  [1.15, -1.15, 1.65, -1.65, 2.15, -2.15, 2.65, -2.65]
    .map((dx): LocalPose => [y.doorX + dx, y.wall.z + WALL_OFFSET_M + hd, 0])
    .filter(([x]) => Math.abs(x) + hw <= y.wall.x + 0.8);

function* localPoses(
  y: BuildingYard,
  anchor: YardAnchor,
  [hw, hd]: Xz,
  flip: 1 | -1,
): Iterable<LocalPose> {
  const span = y.wall.x - hw;
  switch (anchor) {
    case 'door':
      return yield* doorPoses(y, [hw, hd]);
    case 'front': {
      const away = y.doorX > 0 ? -1 : 1;
      for (const sign of [away, -away]) {
        for (const x of slide(span * sign, y.doorX)) yield [x, y.wall.z + WALL_OFFSET_M + hd, 0];
      }
      return;
    }
    case 'side':
      for (const sign of [flip, -flip]) {
        for (const z of slide(y.wall.z - hw - 0.5, -y.wall.z + hw))
          yield [sign * (y.wall.x + WALL_OFFSET_M + hd), z, sign * 90];
      }
      return;
    case 'back':
      for (const x of slide(flip * span, -flip * span))
        yield [x, -y.wall.z - WALL_OFFSET_M - hd, 180];
      return;
    case 'yard':
      return yield* yardPoses(y, [hw, hd], flip);
  }
}

function* yardPoses(y: BuildingYard, [hw, hd]: Xz, flip: 1 | -1): Iterable<LocalPose> {
  const [near, far] = [-y.wall.z - 0.6 - hd, y.lot.backZ + 0.45 + hd];
  if (far > near) return;
  const [a, b] = [y.lot.minX + 0.45 + hw, y.lot.maxX - 0.45 - hw];
  for (const z of slide(far, near)) {
    for (const x of flip > 0 ? slide(a, b) : slide(b, a)) yield [x, z, 0];
  }
}

/** Retry wall anchors one row outward only after exhausting the preferred row. */
function* anchorPoses(
  yard: BuildingYard,
  anchor: YardAnchor,
  half: Xz,
  flip: 1 | -1,
): Iterable<PropPose> {
  const rows = anchor === 'door' || anchor === 'yard' ? 1 : 2;
  for (let row = 0; row < rows; row++) {
    for (const [x, z, turn] of localPoses(yard, anchor, half, flip)) {
      const dz = turn === 180 ? -1 : turn === 0 ? 1 : 0;
      const at = yardPoint(yard, x + row * Math.sign(turn % 180), z + row * dz);
      yield { at, facingDeg: yard.entry.placement.facingDeg + turn };
    }
  }
}

interface TreeStrip {
  readonly z: number;
  readonly start: number;
  readonly count: number;
}

const clippedStrip = (
  range: Xz,
  x0: number,
  lastX: number,
  z: number,
  valid: (i: number) => boolean,
): TreeStrip | null => {
  let start = Math.max(0, Math.floor((range[0] - x0) / SLIDE_M));
  let end = Math.min(lastX, Math.ceil((range[1] - x0) / SLIDE_M));
  while (start <= end && !valid(start)) start++;
  while (end >= start && !valid(end)) end--;
  return start <= end ? { z, start, count: end - start + 1 } : null;
};

/** Clip on the original half-metre lattice, retaining the world-distance test at both edges. */
function* treeStrips(y: BuildingYard): Iterable<TreeStrip> {
  const x0 = y.lot.minX - 3;
  const z0 = y.lot.backZ - 2;
  const lastX = Math.floor((y.lot.maxX + 3 - x0) / SLIDE_M);
  const firstZ = Math.max(0, Math.floor((-y.wall.z - 5 - z0) / SLIDE_M));
  const lastZ = Math.floor((y.wall.z - z0) / SLIDE_M);
  const box = y.entry.placement;
  for (let row = firstZ; row <= lastZ; row++) {
    const z = z0 + row * SLIDE_M;
    // Cardinal placements keep local axes independent, including rounding after translation.
    const localZ = placementLocalOffset(box, ...yardPoint(y, 0, z))[1];
    const dz = Math.max(0, Math.abs(localZ) - y.wall.z);
    if (dz > 5) continue;
    const outer = y.wall.x + Math.sqrt(25 - dz * dz);
    const inner = y.wall.x + Math.sqrt(Math.max(0, 9 - dz * dz));
    const ranges =
      dz >= 3 ? [[-outer, outer] as const] : [[-outer, -inner] as const, [inner, outer] as const];
    const valid = (i: number) => {
      const d = distToPlacementBox(box, ...yardPoint(y, x0 + i * SLIDE_M, z));
      return d >= 3 && d <= 5;
    };
    for (const range of ranges) {
      const strip = clippedStrip(range, x0, lastX, z, valid);
      if (strip) yield strip;
    }
  }
}

function* stripPoints(y: BuildingYard, skip: number, limit: number): Iterable<Xz> {
  for (const { z, start, count } of treeStrips(y)) {
    for (let i = skip; i < count; i++) {
      yield yardPoint(y, y.lot.minX - 3 + (start + i) * SLIDE_M, z);
      if (--limit === 0) return;
    }
    skip = Math.max(0, skip - count);
  }
}

/** A first attempt needs only its first strip. Later trees rotate by the exact ring length. */
const treeSpots = (yard: BuildingYard, target: number) => {
  // A lot containing the building always reaches the side ring. For offset lots,
  // exclude empty rings before they can trigger a missing-import diagnostic.
  const { lot, wall } = yard;
  const coversWall = lot.minX <= -wall.x && lot.maxX >= wall.x + SLIDE_M && lot.backZ <= -wall.z;
  if (!coversWall && treeStrips(yard)[Symbol.iterator]().next().done) return null;
  const length = createLazyValue(() => {
    let total = 0;
    for (const strip of treeStrips(yard)) total += strip.count;
    return total;
  });
  return (index: number): Iterable<Xz> => ({
    *[Symbol.iterator]() {
      const n = index === 0 ? 0 : length();
      const offset = n ? (index * Math.max(1, Math.floor(n / target))) % n : 0;
      yield* stripPoints(yard, offset, Infinity);
      if (offset) yield* stripPoints(yard, 0, offset);
    },
  });
};

export const dressingSettlements = (sites: readonly WorldCompiledSettlement[]) => {
  const index = createLazyValue(() => {
    const bins = new WorldBoundsIndex<WorldCompiledSettlement>();
    for (const site of sites) bins.add(settlementAabb(site), site);
    return bins;
  });
  return (region: WorldXzBounds, local: WorldCompiledSettlement) => {
    const matches = [local];
    for (const { value } of index().query(region))
      if (value.name !== local.name) matches.push(value);
    return matches;
  };
};

const buildParcelMasks = (village: PlannedVillage): WorldVillageExclusionMask[] =>
  village.entries.map((e) => ({
    kind: 'parcel' as const,
    center: [e.placement.position[0], e.placement.position[2]] as const,
    halfSize: [e.placement.footprint[0] * 0.5 + 2.8, e.placement.footprint[1] * 0.5 + 2.8] as const,
    rotationDeg: e.placement.facingDeg,
  }));

const settlementOf = (
  village: PlannedVillage,
  lanes: readonly WorldCompiledLane[],
  masks: readonly WorldVillageExclusionMask[],
): WorldCompiledSettlement => {
  return {
    ...settlementSite(village),
    placements: village.entries.map((e) => e.placement),
    village: {
      plan: village.plan,
      center: village.center,
      dressing: village.dressing,
      plazaCenter: village.plazaCenter,
      plazaRadius: village.plazaRadius,
      plazaElevation: village.plazaElevation,
      lanes,
      plinths: [],
      props: [],
      exclusionMasks: masks,
      ...(village.fortification ? { fortification: village.fortification } : {}),
    },
  };
};

const createDressingContext = (
  village: PlannedVillage,
  env: VillageTerrainEnv,
  lanes: readonly WorldCompiledLane[],
  laneMasks: readonly WorldVillageExclusionMask[],
  roads: readonly WorldCompiledRoad[],
  yards: readonly BuildingYard[],
  trees: VillageTreeScope,
  resolver: PlacementResolver,
  settlements: ReturnType<typeof dressingSettlements>,
): DressingCtx => {
  const masks = [...buildParcelMasks(village), ...laneMasks];
  const villageSettlement = settlementOf(village, lanes, masks);
  const pad = settlementRadius(villageSettlement) + 24;
  const landUse = buildLandUseWindow(env, radiusBounds(...village.at, pad), (region) =>
    settlements(region, villageSettlement),
  );
  return {
    resolver,
    village,
    env,
    lanes,
    roads,
    landUse,
    ...createDressingClearance(
      village,
      lanes,
      dressingRoads(env, roads),
      yards.map(doorwayBox),
      village.anchors,
      env.fixtures,
      trees.growth,
    ),
    masks,
    tally: new Map(),
    trees,
  };
};

/** Wears the paving in, then clutters its walls, frames it with kerbs and hangs lines over it. */
const finishStreets = (ctx: DressingCtx, yards: readonly BuildingYard[]): void => {
  const { village, env, lanes, roads } = ctx;
  wearStreets(village, lanes, roads, ctx.props, env, buildVillageFootprintMask(village, env));
  groundWalls(ctx, yards);
  layKerbs(ctx);
  hangStreetLines(ctx);
};

export const initVillageDressing = (
  village: PlannedVillage,
  env: VillageTerrainEnv,
  lanes: readonly WorldCompiledLane[],
  laneMasks: readonly WorldVillageExclusionMask[],
  roads: readonly WorldCompiledRoad[],
  trees: VillageTreeScope,
  resolver: PlacementResolver,
  settlements: ReturnType<typeof dressingSettlements>,
): { readonly ctx: DressingCtx; readonly yards: readonly BuildingYard[] } => {
  const yards = villageYards(village);
  const ctx = createDressingContext(
    village,
    env,
    lanes,
    laneMasks,
    roads,
    yards,
    trees,
    resolver,
    settlements,
  );
  placeCenterpiece(ctx);
  return { ctx, yards };
};

export const finishVillageDressing = (
  ctx: DressingCtx,
  yards: readonly BuildingYard[],
  treeSites: readonly VillageTreeSite[],
): void => {
  dressGates(ctx);
  if (ctx.village.theme.features.street_furniture) {
    dressModernUrban(ctx, yards);
  } else {
    dressYards(ctx, yards, treeSites);
  }
  stampVillageTrees(ctx, 'alley', treeSites);
  lightJunctions(ctx);
  if (!ctx.village.theme.features.street_furniture) {
    lightStreets(ctx);
    finishStreets(ctx, yards);
  }
};

const HEARTH_KIND = 'hearth';

/** Building hearths always cast shadows. Modern settlements keep every fixture steady. */
export const buildingLightEffects = (
  kind: string,
  theme: SettlementTheme | undefined,
): Pick<WorldNightLight, 'shadow' | 'flicker'> => {
  const steady = theme?.features.steady_lights;
  if (kind === HEARTH_KIND) return steady ? { shadow: true } : { shadow: true, flicker: 0.1 };
  if (!steady && (kind === 'torch' || kind === 'emissive_prop')) return { flicker: 0.045 };
  return {};
};

type TreeTerrain = StreetTreeTerrainView &
  Pick<import('../contract').WorldProduct, 'fixtures' | 'growth'>;

const streetTreePoiViolation = (
  poi: WorldSourceUnit['pois'][number],
  at: readonly [number, number],
  inSettlement: boolean,
  settlements: readonly WorldCompiledSettlement[],
  roads: readonly WorldCompiledRoad[],
  terrain: TreeTerrain,
  poiViolation: ReturnType<typeof indexPoiObstacles>,
  excludePoiId: number,
): string | null =>
  (poi.hasExplicitY ? checkStreetPlantingElevation(at, poi.at[1], terrain) : null) ??
  streetTreeSiteViolation(at, {
    settlements,
    roads,
    poiViolation,
    excludePoiId,
    fixtures: terrain.fixtures,
    growth: terrain.growth,
    ...(inSettlement ? { terrain } : {}),
    ...(poi.hasExplicitY ? { groundY: poi.at[1] } : {}),
  });

const assertStreetTreePoiClearance = (
  poi: WorldSourceUnit['pois'][number],
  poiViolation: ReturnType<typeof indexPoiObstacles>,
  excludePoiId: number,
  settlements: readonly WorldCompiledSettlement[],
  roads: readonly WorldCompiledRoad[],
  terrain: TreeTerrain,
  file: string,
): void => {
  const at = [poi.at[0], poi.at[2]] as const;
  const streetHalfSpread = TREE_SCALE_TIERS.street.maxSpreadM * 0.5;
  const inSettlement = hitsSettlementFootprint(at[0], at[1], streetHalfSpread, settlements);
  const violation = streetTreePoiViolation(
    poi,
    at,
    inSettlement,
    settlements,
    roads,
    terrain,
    poiViolation,
    excludePoiId,
  );
  if (violation) {
    failWorldLayout(
      file,
      poi.span,
      `poi ${poi.name} street tree crown and grate pit clear of lanes, facades, crowns and lamp heads`,
      `${poi.asset} (${violation})`,
    );
  }
  if (inSettlement) markStreetTreeGrateCell(terrain, at);
};

export const assertTreePoiClearance = (
  source: WorldSourceUnit,
  pois: readonly WorldCompiledPoi[],
  settlements: readonly WorldCompiledSettlement[],
  roads: readonly WorldCompiledRoad[],
  terrain: TreeTerrain,
  file: string,
): void => {
  const fixtures = terrain.fixtures;
  let poiViolation: ReturnType<typeof indexPoiObstacles> | undefined;
  const generatedStreetTrees = fixedStreetTreeCentres(terrain.growth, terrain, settlements, []);
  for (const [i, p] of source.pois.entries()) {
    if (forestCrownIntersectsSettlement(terrain.growth, p.asset, p.at[0], p.at[2], settlements)) {
      failWorldLayout(file, p.span, `poi ${p.name} forest tree crown outside settlements`, p.asset);
    }
    if (isStreetTreeAsset(terrain.growth, p.asset)) {
      poiViolation ??= indexPoiObstacles(pois, fixtures, terrain.growth);
      assertStreetTreePoiClearance(p, poiViolation, i, settlements, roads, terrain, file);
    } else {
      const violation = firstStreetTreeObstacleViolation(
        generatedStreetTrees,
        pois[i]!,
        fixtures,
        terrain.growth,
      );
      if (violation) {
        failWorldLayout(
          file,
          p.span,
          `poi ${p.name} clear of generated street tree crowns and grate pits`,
          `${p.asset} (${violation})`,
        );
      }
    }
  }
};
