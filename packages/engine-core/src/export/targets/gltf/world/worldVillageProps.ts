import type { WorldPropAsset } from '../../../../compiler/world/village';
import { BENCH_SEAT } from '../../../../compiler/world/village/propCatalog';
import type { VoxelGrid } from './worldPropGrid';
import { MAT, box, pair, voxels, type PropMaterial } from './worldPropKit';
import {
  buildBarrelStack,
  buildEaveLantern,
  buildFlowerTrough,
  buildGrainSacks,
  buildKerbStone,
  buildLaundrySpan,
  buildLongBunting,
  buildShortBunting,
  buildSplitFirewood,
  buildStonePlanter,
  buildWallIvy,
  buildWallMoss,
  buildWallWeeds,
} from './worldAlleyProps';
import {
  buildBakeryStall,
  buildClothStall,
  buildForgeSign,
  buildHerbPots,
  buildHitchingRail,
  buildLaundryLine,
  buildMarketStall,
  buildNoticeBoard,
  buildTavernSign,
  buildTraderSign,
  buildWheelbarrow,
} from './worldCraftProps';
import {
  buildAcOutdoorUnit,
  buildAlleyDumpster,
  buildAlleyPipes,
  buildBusShelter,
  buildCafeTableSet,
  buildDeliveryScooter,
  buildNeonSignHorizontal,
  buildNeonSignVertical,
  buildParkedSedan,
  buildParkedVan,
  buildShopAwning,
  buildStreetTreeGrate,
  buildTrafficSignal,
  buildUrbanTrashBin,
  buildUtilityPole,
  buildUtilityWire,
  buildVendingMachine,
} from './worldModernProps';
import {
  buildAlarmBell,
  buildTownSignpost,
  buildWallLantern,
  buildWarBanner,
  buildWarTotem,
} from './worldPoiProps';
import {
  buildAnvil,
  buildBarrels,
  buildCart,
  buildCoal,
  buildCrates,
  buildFence,
  buildGarden,
  buildGate,
  buildGrain,
  buildGreens,
  buildHay,
  buildShopSign,
  buildTrough,
  buildWoodpile,
  buildYardWall,
} from './worldYardProps';

const buildWell = (): VoxelGrid =>
  voxels(0.18, [
    box(MAT.darkStone, [-4, 0, -4], [4, 0, 4]),
    box(MAT.stone, [-3, 1, -3], [3, 4, 3]),
    box(MAT.darkStone, [-3, 5, -3], [3, 5, 3]),
    box(MAT.water, [-2, 5, -2], [2, 5, 2]),
    pair(MAT.darkWood, [3, 6, 0], [3, 12, 0]),
    box(MAT.log, [-2, 10, 0], [2, 10, 0]),
    box(MAT.linen, [0, 7, 0], [0, 9, 0]),
    box(MAT.wood, [0, 6, 0]),
    box(MAT.thatch, [-5, 13, -4], [5, 13, 4]),
    box(MAT.thatch, [-5, 14, -2], [5, 14, 2]),
    box(MAT.darkWood, [-5, 15, 0], [5, 15, 0]),
  ]);

const buildFountain = (): VoxelGrid =>
  voxels(0.2, [
    box(MAT.darkStone, [-6, 0, -5], [6, 0, 5]),
    box(MAT.darkStone, [-5, 0, -6], [5, 0, 6]),
    box(MAT.stone, [-5, 1, -5], [5, 2, 5]),
    box(MAT.water, [-4, 2, -4], [4, 2, 4]),
    box(MAT.stone, [-1, 2, -1], [1, 5, 1]),
    box(MAT.stone, [-2, 6, -2], [2, 6, 2]),
    box(MAT.water, [-1, 6, -1], [1, 6, 1]),
    box(MAT.darkStone, [0, 6, 0], [0, 8, 0]),
    box(MAT.water, [0, 9, 0]),
  ]);

const buildHearth = (): VoxelGrid =>
  voxels(0.19, [
    box(MAT.darkStone, [-4, 0, -3], [4, 0, 3]),
    box(MAT.darkStone, [-3, 0, -4], [3, 0, 4]),
    box(MAT.stone, [-3, 1, -3], [3, 1, 3]),
    box(MAT.coal, [-2, 1, -2], [2, 1, 2]),
    box(MAT.log, [-2, 2, 0], [2, 2, 0]),
    box(MAT.log, [0, 2, -2], [0, 2, 2]),
    box(MAT.ember, [-1, 2, -1], [1, 3, 1]),
    box(MAT.glow, [0, 4, 0], [0, 5, 0]),
  ]);

const buildLantern = (): VoxelGrid =>
  voxels(0.125, [
    box(MAT.darkStone, [-1, 0, -1], [1, 1, 1]),
    box(MAT.darkWood, [0, 2, 0], [0, 16, 0]),
    box(MAT.iron, [-1, 17, -1], [1, 17, 1]),
    box(MAT.glow, [-1, 18, -1], [1, 20, 1]),
    box(MAT.iron, [-1, 21, -1], [1, 21, 1]),
    box(MAT.iron, [0, 22, 0]),
  ]);

const buildBench = (seat: PropMaterial, frame: PropMaterial): VoxelGrid =>
  voxels(BENCH_SEAT.voxelM, [
    box(seat, [-6, BENCH_SEAT.layer, -2], [6, BENCH_SEAT.layer, 2]),
    pair(frame, [5, 0, -2], [5, 3, 1]),
    pair(frame, [5, 5, -3], [5, 8, -3]),
    box(seat, [-6, 7, -3], [6, 9, -3]),
  ]);

const buildStreetlight = (): VoxelGrid =>
  voxels(0.12, [
    box(MAT.concrete, [-1, 0, -1], [1, 0, 1]),
    box(MAT.steel, [0, 1, 0], [0, 25, 0]),
    box(MAT.steel, [-1, 26, -1], [1, 26, 2]),
    box(MAT.led, [-1, 25, 1], [1, 25, 2]),
  ]);

const buildPlanter = (): VoxelGrid =>
  voxels(0.16, [
    box(MAT.concrete, [-3, 0, -3], [3, 2, 3]),
    box(MAT.soil, [-2, 2, -2], [2, 2, 2]),
    box(MAT.leaf, [-2, 3, -2], [2, 4, 2]),
    box(MAT.paleLeaf, [-1, 5, -1], [1, 5, 1]),
  ]);

const buildBollard = (): VoxelGrid =>
  voxels(0.12, [
    box(MAT.steel, [-1, 0, -1], [1, 6, 1]),
    box(MAT.led, [-1, 7, -1], [1, 7, 1]),
    box(MAT.steel, [-1, 8, -1], [1, 8, 1]),
  ]);

const PROP_BUILDERS: Readonly<Record<WorldPropAsset, () => VoxelGrid>> = {
  village_well: buildWell,
  village_fountain: buildFountain,
  village_hearth: buildHearth,
  market_stall: buildMarketStall,
  stall_cloth: buildClothStall,
  stall_bakery: buildBakeryStall,
  notice_board: buildNoticeBoard,
  village_lantern: buildLantern,
  wall_lantern: buildWallLantern,
  town_signpost: buildTownSignpost,
  war_banner: buildWarBanner,
  alarm_bell: buildAlarmBell,
  goblin_war_totem: buildWarTotem,
  village_bench: () => buildBench(MAT.wood, MAT.darkWood),
  village_crates: buildCrates,
  village_barrels: buildBarrels,
  village_cart: buildCart,
  village_garden: buildGarden,
  village_woodpile: buildWoodpile,
  village_hay: buildHay,
  village_trough: buildTrough,
  village_coal: buildCoal,
  village_anvil: buildAnvil,
  village_sign: buildShopSign,
  sign_tavern: buildTavernSign,
  sign_forge: buildForgeSign,
  sign_shop: buildTraderSign,
  herb_pots: buildHerbPots,
  laundry_line: buildLaundryLine,
  wheelbarrow: buildWheelbarrow,
  hitching_rail: buildHitchingRail,
  barrel_stack: buildBarrelStack,
  grain_sacks: buildGrainSacks,
  split_firewood: buildSplitFirewood,
  stone_planter: buildStonePlanter,
  flower_trough: buildFlowerTrough,
  wall_ivy: buildWallIvy,
  wall_moss: buildWallMoss,
  wall_weeds: buildWallWeeds,
  kerb_stone: buildKerbStone,
  eave_lantern: buildEaveLantern,
  bunting_short: buildShortBunting,
  bunting_long: buildLongBunting,
  laundry_span: buildLaundrySpan,
  village_fence: buildFence,
  village_wall: buildYardWall,
  village_gate: buildGate,
  crop_grain: buildGrain,
  crop_greens: buildGreens,
  modern_streetlight: buildStreetlight,
  modern_bench: () => buildBench(MAT.concrete, MAT.steel),
  modern_planter: buildPlanter,
  modern_bollard: buildBollard,
  traffic_signal: buildTrafficSignal,
  bus_shelter: buildBusShelter,
  street_tree_grate: buildStreetTreeGrate,
  vending_machine: buildVendingMachine,
  urban_trash_bin: buildUrbanTrashBin,
  cafe_table_set: buildCafeTableSet,
  utility_pole: buildUtilityPole,
  utility_wire: buildUtilityWire,
  shop_awning: buildShopAwning,
  neon_sign_vertical: buildNeonSignVertical,
  neon_sign_horizontal: buildNeonSignHorizontal,
  ac_outdoor_unit: buildAcOutdoorUnit,
  alley_pipes: buildAlleyPipes,
  alley_dumpster: buildAlleyDumpster,
  parked_sedan: buildParkedSedan,
  parked_van: buildParkedVan,
  delivery_scooter: buildDeliveryScooter,
};

/** The voxel grid of a catalog prop; every catalog entry has exactly one. */
export const buildWorldPropGrid = (asset: WorldPropAsset, variant = 0): VoxelGrid =>
  asset === 'parked_sedan' ? buildParkedSedan(variant) : PROP_BUILDERS[asset]();
