import { hash2d, type PlannedVillage } from './contract';
import type { WorldPropAsset } from './propCatalog';
import { propSpecOf } from './propCatalog';
import { signMounts } from './facade';
import { plantYardCorners } from './greenery';
import { mountProp, placeProp, placeTree, type DressingCtx } from './propSite';
import { buildingRoleProfile, type YardKit } from './roles';
import {
  anchorPoses,
  buildingYard,
  treeSpots,
  yardPoint,
  type BuildingYard,
  type YardAnchor,
} from './yardAnchors';
import { encloseYard } from './enclosure';
import { hangEaveLamps } from './overhead';

interface KitItem {
  readonly asset: WorldPropAsset;
  readonly anchors: readonly YardAnchor[];
  /** Part of the yards that show this extra; without it the piece belongs to the trade. */
  readonly share?: number;
}

const item = (asset: WorldPropAsset, ...anchors: readonly YardAnchor[]): KitItem => ({
  asset,
  anchors,
});
const extra = (
  share: number,
  asset: WorldPropAsset,
  ...anchors: readonly YardAnchor[]
): KitItem => ({
  ...item(asset, ...anchors),
  share,
});

const DOOR_LAMP = item('wall_lantern', 'door', 'front', 'side');

/** What each trade keeps outside, most telling first; `medium` dressing stops after three. */
const YARD_KITS: Readonly<Record<YardKit, readonly KitItem[]>> = {
  cottage: [
    item('village_woodpile', 'back', 'side', 'yard'),
    item('village_garden', 'yard', 'side', 'back'),
    item('village_bench', 'front', 'side', 'back'),
    extra(0.7, 'herb_pots', 'door', 'front'),
    extra(0.5, 'laundry_line', 'yard'),
    item('village_crates', 'side', 'back', 'yard'),
    extra(0.25, 'wheelbarrow', 'side', 'yard'),
  ],
  shopfront: [
    DOOR_LAMP,
    item('village_crates', 'front', 'back', 'side'),
    item('village_barrels', 'back', 'side', 'yard'),
    extra(0.6, 'herb_pots', 'door', 'front'),
  ],
  forge: [
    item('village_coal', 'side', 'back', 'yard'),
    item('village_anvil', 'front', 'side', 'back'),
    item('village_trough', 'side', 'front', 'back'),
    DOOR_LAMP,
    item('village_crates', 'back', 'side'),
    extra(1, 'wheelbarrow', 'side', 'back', 'yard'),
  ],
  inn: [
    DOOR_LAMP,
    item('village_barrels', 'side', 'front', 'back'),
    item('village_bench', 'front', 'side'),
    item('hitching_rail', 'front', 'side', 'back'),
    item('village_trough', 'front', 'side', 'back'),
    item('village_bench', 'side', 'front', 'back'),
    extra(1, 'herb_pots', 'door', 'front'),
    item('village_barrels', 'back', 'side'),
    item('village_cart', 'side', 'back', 'yard'),
  ],
  farm: [
    item('village_hay', 'yard', 'side', 'back'),
    item('village_woodpile', 'side', 'back', 'yard'),
    item('village_garden', 'yard', 'side', 'back'),
    item('village_cart', 'side', 'back', 'yard'),
    DOOR_LAMP,
    extra(1, 'hitching_rail', 'side', 'front', 'back'),
    extra(0.7, 'wheelbarrow', 'side', 'yard', 'back'),
    extra(0.6, 'village_trough', 'side', 'back', 'yard'),
    extra(0.4, 'laundry_line', 'yard'),
  ],
  civic: [
    item('village_bench', 'front', 'side'),
    DOOR_LAMP,
    item('war_banner', 'door', 'front', 'side'),
    item('village_bench', 'side', 'front'),
  ],
  none: [],
};

const TRADE_SIGNS: Partial<Readonly<Record<YardKit, WorldPropAsset>>> = {
  inn: 'sign_tavern',
  forge: 'sign_forge',
  shopfront: 'sign_shop',
};
const SIGN_REACH_M = 0.5;

/** Hangs the trade's sign from the front wall, or stands it on a post where no wall can carry it. */
const hangTradeSign = (ctx: DressingCtx, yard: BuildingYard, kit: YardKit): void => {
  const asset = TRADE_SIGNS[kit];
  if (!asset) return;
  const { placement: p, structureRef } = yard.entry;
  const id = `shop_sign_${p.alias}`;
  const mount = structureRef && signMounts(structureRef)[0];
  if (mount) {
    const at = yardPoint(yard, mount[0], mount[1] + SIGN_REACH_M);
    mountProp(ctx, { id, asset, levelY: p.padElevation }, { at, facingDeg: p.facingDeg });
    return;
  }
  const { half } = propSpecOf('village_sign');
  const poses = (['door', 'front', 'side'] as const).flatMap((a) => anchorPoses(yard, a, half, 1));
  placeProp(ctx, { id, asset: 'village_sign', levelY: p.padElevation }, poses);
};

const MEDIUM_ITEMS = 3;
/** Catalog species a fenced yard grows: fruit trees, or a slender birch where it shades. */
const YARD_TREES = ['orchard_tree', 'orchard_tree', 'silver_birch'] as const;

const dressYard = (ctx: DressingCtx, yard: BuildingYard, kit: YardKit, lit: boolean): void => {
  const p = yard.entry.placement;
  const flip = hash2d(p.position[0], p.position[2], 557) < 0.5 ? -1 : 1;
  const all = YARD_KITS[kit];
  const items = ctx.village.dressing === 'high' ? all : all.slice(0, MEDIUM_ITEMS);
  items.forEach((it, i) => {
    if (lit && it === DOOR_LAMP) return;
    if (it.share !== undefined && hash2d(p.position[0], p.position[2], 607 + i) >= it.share) return;
    const { kind, half } = propSpecOf(it.asset);
    const poses = it.anchors.flatMap((a) => anchorPoses(yard, a, half, flip));
    const pose = placeProp(
      ctx,
      {
        id: `${kind}_${p.alias}_${i + 1}`,
        asset: it.asset,
        levelY: p.padElevation,
        ...(it.share ? { optional: true } : {}),
      },
      poses,
    );
    if (pose && kind === 'garden') {
      ctx.masks.push({
        kind: 'garden',
        center: pose.at,
        halfSize: [half[0] + 0.4, half[1] + 0.4],
        rotationDeg: pose.facingDeg,
      });
    }
  });
};

const ENCLOSED: ReadonlySet<YardKit> = new Set(['cottage', 'farm']);
/** Gardens that also grow a tree; the rest stay open to the sky. */
const TREE_SHARE = 0.55;

const plantYardTree = (ctx: DressingCtx, yard: BuildingYard, kit: YardKit): void => {
  const [x, , z] = yard.entry.placement.position;
  const roll = hash2d(x, z, 563);
  if (kit !== 'civic' && (!ENCLOSED.has(kit) || roll > TREE_SHARE)) return;
  const spots = treeSpots(yard);
  if (spots.length === 0) return;
  const asset = YARD_TREES[Math.floor(hash2d(x, z, 569) * YARD_TREES.length)]!;
  placeTree(ctx, { id: `tree_${yard.entry.placement.alias}`, asset }, spots);
};

export const villageYards = (village: PlannedVillage): readonly BuildingYard[] =>
  village.entries.map((e) => buildingYard(village, e));

/** Gives every building the yard of its trade: props, then its enclosure, then shade. */
export const dressYards = (ctx: DressingCtx, yards: readonly BuildingYard[]): void => {
  if (ctx.village.dressing === 'low') return;
  const kitOf = (y: BuildingYard) => buildingRoleProfile(y.entry.placement.role).yard;
  for (const y of yards) hangTradeSign(ctx, y, kitOf(y));
  for (const y of yards) dressYard(ctx, y, kitOf(y), hangEaveLamps(ctx, y));
  for (const y of yards) if (ENCLOSED.has(kitOf(y))) encloseYard(ctx, y);
  for (const y of yards) plantYardTree(ctx, y, kitOf(y));
  for (const y of yards) if (ENCLOSED.has(kitOf(y))) plantYardCorners(ctx, y);
};
