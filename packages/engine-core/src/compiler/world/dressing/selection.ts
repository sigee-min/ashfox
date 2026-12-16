import { streetZone } from '../../../../../library/sdk/language/world';
import { solveSite } from './solveSite';
import { hash2d } from '../../../math/noise';
import type { Xz, PlannedPlacementEntry } from '../village/contract';
import * as site from '../village/propSite';
import type { DressingCtx, PropPose } from '../village/propSite';
import { siteProfile } from '../village/roles';
import { WORLD_SETTLEMENT_TIERS } from '../../../project/world/contract';
import { zoneRules, type DressingKits, type Kit, type Request } from './kits';
type Site = Pick<DressingCtx, 'env' | 'village'>;
const allocate = (items: readonly Request[], budget: number, site: Xz) => {
  if (!Number.isFinite(budget) && items.every((item) => !item.count)) return [...items];
  const capped = Number.isFinite(budget);
  return items.flatMap((item, index) => {
    if (!budget) return [];
    const [lo, hi] = item.count ?? [1, 1];
    const sample = hash2d(Math.round((site[0] + index) * 10), Math.round(site[1] * 10), 631);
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

export const zoneItems = (
  ctx: Site,
  zone: Kit['zone'],
  tags: readonly string[] = [],
  site: Xz = ctx.village.at,
) => {
  const tier = WORLD_SETTLEMENT_TIERS.indexOf(ctx.village.tier) + 1;
  const siteTags = [...tags, ctx.village.palette, ctx.village.theme.tag];
  return siteItems(ctx.env.kits, ctx.village.theme.dressing, zone, siteTags, site, { tier });
};

export const yardTags = ({ building }: PlannedPlacementEntry['placement']) => {
  const yard = siteProfile(building).yard;
  return [...(building?.tags ?? []), yard];
};

export const street = (ctx: Site, at: Request['at']) =>
  zoneItems(ctx, streetZone).find((it) => it.at === at);
type Options = Omit<Parameters<typeof site.placeProp>[1], 'asset' | 'id'>;
type Mount = Omit<Parameters<typeof site.tryMountProp>[1], 'asset' | 'id'>;
type Cells = Iterable<PropPose>;
type Prop = Parameters<typeof site.placeProp>[1];
const stand = (ctx: DressingCtx, { asset, at, role }: Request, req: Prop, poses: Cells) => {
  if (at === 'grove') {
    const spots = Array.from(poses, (p) => p.at);
    const spot = site.placeTree(ctx, { ...req, asset }, spots);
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
    return site.placePlant(ctx, plant, spots);
  }
  const pose = site.placeProp(ctx, req, poses);
  if (pose && req.ownerAlias !== undefined) markGarden(ctx, asset, pose);
  return pose;
};
export const ground = (ctx: DressingCtx, item: Request, options: Options = {}) => {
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
export const mountSite = (ctx: DressingCtx, item: Request, used: Xz[] = []) => {
  const solve = solveSite(item, used);
  return (cells: Cells, name: (index: number) => string, params: Mount, limit = 1) => {
    const place = (poses: Cells, i: number) => {
      const req = { id: name(i), asset: item.asset, ...params };
      for (const pose of poses) if (site.tryMountProp(ctx, req, pose)) return pose;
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
