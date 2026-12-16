import type { Request } from './kits';
import { hash2d } from '../../../math/noise';
import type { Xz } from '../village/contract';
import { signMounts } from '../village/facade';

import { type DressingCtx } from '../village/propSite';
import { mountSite, ground, zoneItems, yardTags } from './selection';
import { anchorPoses, yardPoint, type BuildingYard, type YardAnchor } from '../village/yardAnchors';
import { encloseYard } from './enclosure';
import { stampVillageTrees, type VillageTreeSite } from '../village/villageTrees';

const groundAnchor = (at: Request['at']): at is YardAnchor =>
  ['door', 'front', 'side', 'back', 'yard'].includes(at);
function* kitPoses(yard: BuildingYard, anchors: readonly YardAnchor[], half: Xz, flip: 1 | -1) {
  for (const anchor of anchors) yield* anchorPoses(yard, anchor, half, flip);
}

const hang = (ctx: DressingCtx, yard: BuildingYard, item: Request | undefined, signed = false) => {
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
  if (hang(ctx, yard, sign)) return true;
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
  const flip =
    hash2d(Math.round(p.position[0] * 10), Math.round(p.position[2] * 10), 557) < 0.5 ? -1 : 1;
  const all = requests.filter((r) => groundAnchor(r.at) || r.at === 'wall' || r.at === 'corner');
  const items = ctx.village.dressing === 'high' ? all : all.slice(0, MEDIUM_ITEMS);
  items.forEach((it, i) => {
    if (lit && it.unlit) return;
    if (
      it.chance !== undefined &&
      hash2d(Math.round(p.position[0] * 10), Math.round(p.position[2] * 10), 607 + i) >= it.chance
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
export const dressYards = (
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
    dressYard(ctx, yard, items, hang(ctx, yard, eave, signed));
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
    if (hash2d(Math.round(at[0] * 10), Math.round(at[1] * 10), 593) < 0.4) return;
    const cells = CORNER_OFFSETS.map(([x, z]) => ({
      at: yardPoint(yard, edge + x * inward, lot.backZ + z),
      facingDeg: 0,
    }));
    const bush =
      stands[
        Math.floor(hash2d(Math.round(at[0] * 10), Math.round(at[1] * 10), 601) * stands.length)
      ]!;
    bush(`bush_${entry.placement.alias}_${i + 1}`, cells);
  });
};
