/** Full-block counterpart of every catalog stair: the roof valley/backing block. */
const STAIR_SOLID: Readonly<Record<string, string>> = {
  'minecraft:oak_stairs': 'minecraft:oak_planks',
  'minecraft:spruce_stairs': 'minecraft:spruce_planks',
  'minecraft:dark_oak_stairs': 'minecraft:dark_oak_planks',
  'minecraft:birch_stairs': 'minecraft:birch_planks',
  'minecraft:cherry_stairs': 'minecraft:cherry_planks',
  'minecraft:cobblestone_stairs': 'minecraft:cobblestone',
  'minecraft:stone_brick_stairs': 'minecraft:stone_bricks',
  'minecraft:brick_stairs': 'minecraft:bricks',
  'minecraft:deepslate_brick_stairs': 'minecraft:deepslate_bricks',
  'minecraft:deepslate_tile_stairs': 'minecraft:deepslate_tiles',
  'minecraft:polished_deepslate_stairs': 'minecraft:polished_deepslate',
  'minecraft:smooth_quartz_stairs': 'minecraft:smooth_quartz',
  'minecraft:quartz_stairs': 'minecraft:quartz_block',
  'minecraft:purpur_stairs': 'minecraft:purpur_block',
};

/** Returns the catalog full block backing a stair block name, or null for non-stairs. */
export const solidBlockForStair = (name: string): string | null =>
  Object.prototype.hasOwnProperty.call(STAIR_SOLID, name) ? STAIR_SOLID[name]! : null;
