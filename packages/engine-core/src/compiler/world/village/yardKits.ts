import { hash2d, type PlannedVillage } from './contract';
import type { WorldPropAsset } from './propCatalog';
import { propSpecOf } from './propCatalog';
import { placeProp, placeTree, type DressingCtx } from './propSite';
import { buildingRoleProfile, type YardKit } from './roles';
import {
  anchorPoses,
  buildingYard,
  treeSpots,
  type BuildingYard,
  type YardAnchor,
} from './yardAnchors';
import { encloseYard } from './enclosure';

interface KitItem {
  readonly asset: WorldPropAsset;
  readonly anchors: readonly YardAnchor[];
}

const item = (asset: WorldPropAsset, ...anchors: readonly YardAnchor[]): KitItem => ({
  asset,
  anchors,
});

const DOOR_LAMP = item('wall_lantern', 'door', 'front', 'side');

/** What each trade keeps outside, most telling first; `medium` dressing stops after three. */
const YARD_KITS: Readonly<Record<YardKit, readonly KitItem[]>> = {
  cottage: [
    item('village_woodpile', 'back', 'side', 'yard'),
    item('village_garden', 'yard', 'side', 'back'),
    item('village_bench', 'front', 'side', 'back'),
    item('village_crates', 'side', 'back', 'yard'),
  ],
  shopfront: [
    DOOR_LAMP,
    item('village_sign', 'door', 'front', 'side'),
    item('village_crates', 'front', 'back', 'side'),
    item('village_barrels', 'back', 'side', 'yard'),
  ],
  forge: [
    item('village_coal', 'side', 'back', 'yard'),
    item('village_anvil', 'front', 'side', 'back'),
    item('village_trough', 'side', 'front', 'back'),
    DOOR_LAMP,
    item('village_sign', 'door', 'front', 'side'),
    item('village_crates', 'back', 'side'),
  ],
  inn: [
    item('village_sign', 'door', 'front', 'side'),
    DOOR_LAMP,
    item('village_barrels', 'side', 'front', 'back'),
    item('village_bench', 'front', 'side'),
    item('village_bench', 'side', 'front', 'back'),
    item('village_barrels', 'back', 'side'),
    item('village_cart', 'side', 'back', 'yard'),
  ],
  farm: [
    item('village_hay', 'yard', 'side', 'back'),
    item('village_woodpile', 'side', 'back', 'yard'),
    item('village_garden', 'yard', 'side', 'back'),
    item('village_cart', 'side', 'back', 'yard'),
    DOOR_LAMP,
  ],
  civic: [
    item('village_bench', 'front', 'side'),
    DOOR_LAMP,
    item('war_banner', 'door', 'front', 'side'),
    item('village_bench', 'side', 'front'),
  ],
  none: [],
};

const MEDIUM_ITEMS = 3;
const YARD_TREES = ['apple_tree', 'birch_tree', 'oak_tree'] as const;

const dressYard = (ctx: DressingCtx, yard: BuildingYard, kit: YardKit): void => {
  const p = yard.entry.placement;
  const flip = hash2d(p.position[0], p.position[2], 557) < 0.5 ? -1 : 1;
  const all = YARD_KITS[kit];
  const items = ctx.village.dressing === 'high' ? all : all.slice(0, MEDIUM_ITEMS);
  items.forEach((it, i) => {
    const { kind, half } = propSpecOf(it.asset);
    const poses = it.anchors.flatMap((a) => anchorPoses(yard, a, half, flip));
    const pose = placeProp(
      ctx,
      { id: `${kind}_${p.alias}_${i + 1}`, asset: it.asset, levelY: p.padElevation },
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
  placeTree(ctx, `tree_${yard.entry.placement.alias}`, asset, 'ground', spots);
};

export const villageYards = (village: PlannedVillage): readonly BuildingYard[] =>
  village.entries.map((e) => buildingYard(village, e));

/** Gives every building the yard of its trade: props, then its enclosure, then shade. */
export const dressYards = (ctx: DressingCtx, yards: readonly BuildingYard[]): void => {
  if (ctx.village.dressing === 'low') return;
  const kitOf = (y: BuildingYard) => buildingRoleProfile(y.entry.placement.role).yard;
  for (const y of yards) dressYard(ctx, y, kitOf(y));
  for (const y of yards) if (ENCLOSED.has(kitOf(y))) encloseYard(ctx, y);
  for (const y of yards) plantYardTree(ctx, y, kitOf(y));
};
