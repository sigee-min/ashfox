import { parseBlockState } from '../../../project/structure/state';
import type { PlayableInteractable } from '../contract';
import { derivePhysicsFlags, type BlockPhysicsFlags } from './passability';
import { tileSemantics, type SurfaceMaterial } from './tileSemantics';
import { TREE_BARK_BLOCKS, TREE_LEAF_BLOCKS } from './treeBlocks';

export type BlockShapeKind =
  | 'air'
  | 'full'
  | 'stair'
  | 'slab'
  | 'fence'
  | 'wall'
  | 'pane'
  | 'door'
  | 'trapdoor'
  | 'lantern'
  | 'torch'
  | 'bed'
  | 'chest'
  | 'ladder'
  | 'carpet'
  | 'chain'
  | 'pot'
  | 'campfire'
  | 'anvil'
  | 'table'
  | 'vine';

export type BlockRenderLayer = 'opaque' | 'cutout' | 'emissive';
type BlockZoneKind = 'exterior' | 'interior';
type BlockEmissiveKind = 'soul' | 'lantern' | 'hearth' | 'furnace' | 'torch';

/** Closed block semantics: the single authority every structure consumer reads. */
export interface BlockDescriptor extends BlockPhysicsFlags {
  readonly keys: readonly string[];
  readonly shape: BlockShapeKind;
  readonly layer: BlockRenderLayer;
  readonly zone: BlockZoneKind;
  readonly solidOpaque: boolean;
  /** Door leaf state. Other shapes have no door leaf. */
  readonly doorOpen: boolean | null;
  readonly furniture: boolean;
  /** Derived: `emissive !== null`. */
  readonly light: boolean;
  readonly emissive: BlockEmissiveKind | null;
  readonly material: SurfaceMaterial;
  readonly interact: PlayableInteractable['kind'] | null;
  /** Visible structural framing (logs, fences) for facade scoring. */
  readonly framing: boolean;
  /** Glass pane: glazed panes take window mullions and the interior window glow; bars do not. */
  readonly glazed: boolean;
  /** Pillar block: the `axis` state property orients its end (`top`/`bottom`) faces. */
  readonly pillar: boolean;
  readonly top: string;
  readonly bottom: string;
  readonly side: string;
  readonly front: string;
}

type BlockExtra = Partial<Omit<BlockDescriptor, 'doorOpen' | 'light' | 'shape' | 'standable'>>;
type Derived =
  keyof BlockPhysicsFlags | 'light' | 'material' | 'interact' | 'emissive' | 'doorOpen';
const seal = (
  base: Omit<BlockDescriptor, Derived | 'keys' | 'framing' | 'glazed' | 'pillar'>,
  extra: BlockExtra | undefined,
): BlockDescriptor => {
  const side = extra?.side ?? base.side;
  const traits = SHAPE_TRAITS[base.shape];
  const resolved = extra?.emissive ?? traits?.emissive ?? null;
  return Object.freeze({
    ...base,
    ...extra,
    keys: extra?.keys ?? traits?.keys ?? [],
    emissive: resolved,
    light: resolved !== null,
    doorOpen: null,
    material: extra?.material ?? tileSemantics(side).material,
    interact: extra?.interact ?? traits?.interact ?? null,
    ...derivePhysicsFlags(base.shape, { ...base, ...extra }, extra),
    framing: extra?.framing ?? base.shape === 'fence',
    glazed: extra?.glazed ?? base.shape === 'pane',
    pillar: extra?.pillar ?? false,
  });
};

const full = (
  top: string,
  side = top,
  bottom = top,
  front = side,
  extra?: BlockExtra,
): BlockDescriptor =>
  seal(
    {
      shape: 'full',
      layer: 'opaque',
      zone: 'exterior',
      solidOpaque: true,
      furniture: false,
      top,
      bottom,
      side,
      front,
    },
    extra,
  );

const CUTOUT_SHAPES = new Set<BlockShapeKind>([
  'pane',
  'door',
  'trapdoor',
  'ladder',
  'fence',
  'chain',
  'lantern',
  'torch',
  'campfire',
  'pot',
  'vine',
]);
const INTERIOR_SHAPES = new Set<BlockShapeKind>([
  'bed',
  'chest',
  'carpet',
  'pot',
  'ladder',
  'anvil',
  'table',
]);
const FURNITURE_SHAPES = new Set<BlockShapeKind>([
  'bed',
  'chest',
  'pot',
  'campfire',
  'carpet',
  'anvil',
  'table',
]);
type ShapeTraits = Pick<BlockExtra, 'emissive' | 'interact' | 'keys'>;
const connections = ['north', 'east', 'south', 'west', 'waterlogged'];
const SHAPE_TRAITS: Partial<Record<BlockShapeKind, ShapeTraits>> = {
  stair: { keys: ['facing', 'half', 'shape', 'waterlogged'] },
  fence: { keys: connections },
  pane: { keys: connections },
  wall: { keys: [...connections, 'up'] },
  door: { interact: 'door', keys: ['facing', 'half', 'hinge', 'open', 'powered'] },
  trapdoor: { keys: ['facing', 'half', 'open', 'powered', 'waterlogged'] },
  lantern: { emissive: 'lantern', keys: ['hanging', 'waterlogged'] },
  torch: { emissive: 'torch' },
  campfire: { emissive: 'hearth', keys: ['facing', 'lit', 'signal_fire', 'waterlogged'] },
  bed: { interact: 'bed', keys: ['facing', 'occupied', 'part'] },
  chest: { interact: 'chest', keys: ['facing', 'type', 'waterlogged'] },
  ladder: { keys: ['facing', 'waterlogged'] },
  anvil: { interact: 'anvil', keys: ['facing'] },
  table: { interact: 'workstation' },
};

/** Only state keys shared across variants of the same shape are safe to inherit. */
export const inheritableKeys = (desc: BlockDescriptor): readonly string[] => {
  if (desc.pillar) return ['axis'];
  if (desc.interact === HEATING.interact) return ['facing', 'lit'];
  if (desc.shape === 'slab' && !desc.furniture) return ['type', 'waterlogged'];
  return desc.keys;
};

const shapeBlock = (shape: BlockShapeKind, tile: string, extra?: BlockExtra): BlockDescriptor =>
  seal(
    {
      shape,
      layer: CUTOUT_SHAPES.has(shape) ? 'cutout' : 'opaque',
      zone: INTERIOR_SHAPES.has(shape) ? 'interior' : 'exterior',
      solidOpaque: false,
      furniture: FURNITURE_SHAPES.has(shape),
      top: tile,
      bottom: tile,
      side: tile,
      front: tile,
    },
    extra,
  );

const LOG: BlockExtra = { framing: true, pillar: true };
const FURNITURE: BlockExtra = { layer: 'opaque', zone: 'interior', furniture: true };

const WOOD_CATALOG: Readonly<Record<string, BlockDescriptor>> = {
  'minecraft:oak_planks': full('oak_planks'),
  'minecraft:spruce_planks': full('spruce_planks'),
  'minecraft:dark_oak_planks': full('dark_oak_planks'),
  'minecraft:birch_planks': full('birch_planks'),
  'minecraft:stripped_oak_log': full('oak_log_top', 'oak_planks', undefined, undefined, LOG),
  'minecraft:stripped_spruce_log': full(
    'spruce_log_top',
    'spruce_planks',
    undefined,
    undefined,
    LOG,
  ),
  'minecraft:oak_stairs': shapeBlock('stair', 'oak_planks'),
  'minecraft:spruce_stairs': shapeBlock('stair', 'spruce_planks'),
  'minecraft:dark_oak_stairs': shapeBlock('stair', 'dark_oak_planks'),
  'minecraft:birch_stairs': shapeBlock('stair', 'birch_planks'),
  'minecraft:oak_slab': shapeBlock('slab', 'oak_planks'),
  'minecraft:spruce_slab': shapeBlock('slab', 'spruce_planks'),
  'minecraft:dark_oak_slab': shapeBlock('slab', 'dark_oak_planks'),
  'minecraft:birch_slab': shapeBlock('slab', 'birch_planks'),
  'minecraft:oak_fence': shapeBlock('fence', 'oak_planks'),
  'minecraft:spruce_fence': shapeBlock('fence', 'spruce_planks'),
  'minecraft:dark_oak_fence': shapeBlock('fence', 'dark_oak_planks'),
  'minecraft:oak_door': shapeBlock('door', 'oak_door', { zone: 'exterior', layer: 'cutout' }),
  'minecraft:spruce_door': shapeBlock('door', 'spruce_door', { zone: 'exterior', layer: 'cutout' }),
  'minecraft:dark_oak_door': shapeBlock('door', 'spruce_door', {
    zone: 'exterior',
    layer: 'cutout',
  }),
  'minecraft:iron_door': shapeBlock('door', 'iron_door', { zone: 'exterior', layer: 'cutout' }),
  'minecraft:oak_trapdoor': shapeBlock('trapdoor', 'oak_trapdoor', {
    zone: 'interior',
    layer: 'cutout',
  }),
  'minecraft:spruce_trapdoor': shapeBlock('trapdoor', 'spruce_trapdoor', {
    zone: 'interior',
    layer: 'cutout',
  }),
  'minecraft:dark_oak_trapdoor': shapeBlock('trapdoor', 'dark_oak_planks', {
    zone: 'interior',
    layer: 'opaque',
  }),
};

const STONE_CATALOG: Readonly<Record<string, BlockDescriptor>> = {
  'minecraft:stone': full('stone'),
  'minecraft:smooth_stone': full('smooth_stone'),
  'minecraft:cobblestone': full('cobblestone'),
  'minecraft:mossy_cobblestone': full('mossy_cobblestone'),
  'minecraft:stone_bricks': full('stone_bricks'),
  'minecraft:cracked_stone_bricks': full('stone_bricks'),
  'minecraft:mossy_stone_bricks': full('mossy_stone_bricks'),
  'minecraft:chiseled_stone_bricks': full('chiseled_stone_bricks'),
  'minecraft:deepslate_bricks': full('deepslate_bricks'),
  'minecraft:deepslate_tiles': full('deepslate_tiles'),
  'minecraft:bricks': full('bricks'),
  'minecraft:terracotta': full('terracotta'),
  'minecraft:calcite': full('plaster_cream'),
  'minecraft:white_terracotta': full('plaster_white'),
  'minecraft:light_gray_wool': full('plaster_white'),
  'minecraft:white_wool': full('plaster_white'),
  'minecraft:white_concrete': full('white_concrete'),
  'minecraft:light_gray_concrete': full('light_gray_concrete'),
  'minecraft:gray_concrete': full('gray_concrete'),
  'minecraft:smooth_quartz': full('smooth_quartz'),
  'minecraft:quartz_block': full('smooth_quartz'),
  'minecraft:polished_andesite': full('polished_andesite'),
  'minecraft:polished_deepslate': full('deepslate_tiles'),
  'minecraft:cobblestone_stairs': shapeBlock('stair', 'cobblestone'),
  'minecraft:stone_brick_stairs': shapeBlock('stair', 'stone_bricks'),
  'minecraft:deepslate_brick_stairs': shapeBlock('stair', 'deepslate_bricks'),
  'minecraft:deepslate_tile_stairs': shapeBlock('stair', 'deepslate_tiles'),
  'minecraft:polished_deepslate_stairs': shapeBlock('stair', 'deepslate_tiles'),
  'minecraft:smooth_quartz_stairs': shapeBlock('stair', 'smooth_quartz'),
  'minecraft:brick_stairs': shapeBlock('stair', 'bricks'),
  'minecraft:cobblestone_slab': shapeBlock('slab', 'cobblestone'),
  'minecraft:stone_brick_slab': shapeBlock('slab', 'stone_bricks'),
  'minecraft:deepslate_tile_slab': shapeBlock('slab', 'deepslate_tiles'),
  'minecraft:deepslate_brick_slab': shapeBlock('slab', 'deepslate_bricks'),
  'minecraft:polished_deepslate_slab': shapeBlock('slab', 'deepslate_tiles'),
  'minecraft:smooth_quartz_slab': shapeBlock('slab', 'smooth_quartz'),
  'minecraft:smooth_stone_slab': shapeBlock('slab', 'smooth_stone'),
  'minecraft:cobblestone_wall': shapeBlock('wall', 'cobblestone'),
  'minecraft:stone_brick_wall': shapeBlock('wall', 'stone_bricks'),
  'minecraft:mossy_stone_brick_wall': shapeBlock('wall', 'mossy_stone_bricks'),
  'minecraft:deepslate_brick_wall': shapeBlock('wall', 'deepslate_bricks'),
};

const HEATING = full('smooth_stone', 'stone', 'smooth_stone', 'furnace_front', {
  ...FURNITURE,
  interact: 'furnace',
});
const INTERIOR_CATALOG: Readonly<Record<string, BlockDescriptor>> = {
  'minecraft:glass': shapeBlock('full', 'glass', { layer: 'cutout', solidOpaque: false }),
  'minecraft:glass_pane': shapeBlock('pane', 'glass', { layer: 'cutout' }),
  'minecraft:iron_bars': shapeBlock('pane', 'iron_bars', { layer: 'cutout', glazed: false }),
  'minecraft:iron_block': full('iron_block'),
  'minecraft:gold_block': full('gold_block'),
  'minecraft:copper_block': full('copper_block'),
  'minecraft:exposed_copper': full('exposed_copper'),
  'minecraft:weathered_copper': full('weathered_copper'),
  'minecraft:oxidized_copper': full('oxidized_copper'),
  'minecraft:black_concrete': full('black_concrete'),
  'minecraft:cyan_concrete': full('cyan_concrete'),
  'minecraft:sand': full('sand'),
  'minecraft:gravel': full('gravel'),
  'minecraft:vine': shapeBlock('vine', 'leaves', { zone: 'exterior' }),
  'minecraft:stone_pressure_plate': shapeBlock('carpet', 'smooth_stone', {
    layer: 'opaque',
    zone: 'interior',
    furniture: false,
  }),
  'minecraft:heavy_weighted_pressure_plate': shapeBlock('carpet', 'iron_block', {
    layer: 'opaque',
    zone: 'interior',
    furniture: false,
  }),
  'minecraft:torch': shapeBlock('torch', 'torch', { layer: 'emissive', zone: 'interior' }),
  'minecraft:wall_torch': shapeBlock('torch', 'torch', { layer: 'emissive', zone: 'interior' }),
  'minecraft:lantern': shapeBlock('lantern', 'lantern', { layer: 'emissive', zone: 'exterior' }),
  'minecraft:soul_lantern': shapeBlock('lantern', 'soul_lantern', {
    layer: 'emissive',
    zone: 'exterior',
    emissive: 'soul',
  }),
  'minecraft:glowstone': full('glowstone', 'glowstone', 'glowstone', 'glowstone', {
    layer: 'emissive',
    zone: 'interior',
    emissive: 'lantern',
  }),
  'minecraft:sea_lantern': full('soul_lantern', 'soul_lantern', 'soul_lantern', 'soul_lantern', {
    layer: 'emissive',
    zone: 'interior',
    emissive: 'soul',
  }),
  'minecraft:campfire': shapeBlock('campfire', 'campfire', { layer: 'emissive', zone: 'interior' }),
  'minecraft:soul_campfire': shapeBlock('campfire', 'campfire', {
    layer: 'emissive',
    zone: 'interior',
  }),
  'minecraft:bookshelf': full('oak_planks', 'bookshelf', 'oak_planks', 'bookshelf', {
    zone: 'interior',
    furniture: true,
  }),
  'minecraft:crafting_table': full('crafting_top', 'crafting_side', 'oak_planks', 'crafting_side', {
    zone: 'interior',
    furniture: true,
    interact: 'workstation',
  }),
  'minecraft:smithing_table': shapeBlock('table', 'dark_oak_planks', {
    top: 'iron_block',
    layer: 'opaque',
  }),
  'minecraft:fletching_table': shapeBlock('table', 'birch_planks', {
    top: 'oak_planks',
    layer: 'opaque',
  }),
  'minecraft:cartography_table': shapeBlock('table', 'dark_oak_planks', {
    top: 'oak_planks',
    layer: 'opaque',
  }),
  'minecraft:furnace': HEATING,
  'minecraft:blast_furnace': HEATING,
  'minecraft:barrel': full('spruce_planks', 'barrel_side', 'spruce_planks', 'barrel_side', {
    zone: 'interior',
    furniture: true,
    interact: 'workstation',
  }),
  'minecraft:chest': shapeBlock('chest', 'chest', FURNITURE),
  'minecraft:trapped_chest': shapeBlock('chest', 'chest', FURNITURE),
  'minecraft:red_bed': shapeBlock('bed', 'bed_red', FURNITURE),
  'minecraft:blue_bed': shapeBlock('bed', 'bed_blue', FURNITURE),
  'minecraft:ladder': shapeBlock('ladder', 'ladder', {
    layer: 'cutout',
    zone: 'interior',
    furniture: true,
  }),
  'minecraft:chain': shapeBlock('chain', 'iron_bars', { layer: 'cutout', zone: 'exterior' }),
  'minecraft:end_rod': shapeBlock('chain', 'scifi_led_amber', {
    layer: 'emissive',
    zone: 'exterior',
    emissive: 'lantern',
  }),
  'minecraft:flower_pot': shapeBlock('pot', 'flower_pot', {
    layer: 'cutout',
    zone: 'interior',
    furniture: true,
  }),
  'minecraft:anvil': shapeBlock('anvil', 'iron_block', FURNITURE),
  'minecraft:chipped_anvil': shapeBlock('anvil', 'iron_block', FURNITURE),
  'minecraft:damaged_anvil': shapeBlock('anvil', 'iron_block', FURNITURE),
  'minecraft:cauldron': shapeBlock('slab', 'deepslate_bricks', {
    layer: 'opaque',
    zone: 'interior',
    furniture: true,
    material: 'metal',
    interact: 'workstation',
  }),
  'minecraft:red_carpet': shapeBlock('carpet', 'carpet_red', FURNITURE),
  'minecraft:blue_carpet': shapeBlock('carpet', 'carpet_blue', FURNITURE),
  'minecraft:green_carpet': shapeBlock('carpet', 'carpet_moss', FURNITURE),
  'minecraft:dirt': full('dirt'),
  'minecraft:grass_block': full('grass_top', 'grass_side', 'dirt'),
  'minecraft:hay_block': full('hay_side', undefined, undefined, undefined, { pillar: true }),
};

const SIGN: BlockExtra = { passable: true, keys: ['rotation', 'waterlogged'] };
const BANNER: BlockExtra = { passable: true, keys: ['rotation'] };
const EXTENDED_CATALOG: Readonly<Record<string, BlockDescriptor>> = {
  'minecraft:andesite': full('polished_andesite'),
  'minecraft:tuff': full('tuff'),
  'minecraft:smooth_sandstone': full('sand'),
  'minecraft:cracked_deepslate_bricks': full('deepslate_bricks'),
  'minecraft:red_nether_bricks': full('red_nether_bricks'),
  'minecraft:red_terracotta': full('red_terracotta'),
  'minecraft:stripped_spruce_wood': full('spruce_planks'),
  'minecraft:polished_andesite_wall': shapeBlock('wall', 'polished_andesite'),
  'minecraft:quartz_stairs': shapeBlock('stair', 'smooth_quartz'),
  'minecraft:quartz_slab': shapeBlock('slab', 'smooth_quartz'),
  'minecraft:purpur_block': full('purpur'),
  'minecraft:purpur_stairs': shapeBlock('stair', 'purpur'),
  'minecraft:purpur_slab': shapeBlock('slab', 'purpur'),
  'minecraft:cherry_planks': full('cherry_planks'),
  'minecraft:cherry_stairs': shapeBlock('stair', 'cherry_planks'),
  'minecraft:cherry_slab': shapeBlock('slab', 'cherry_planks'),
  'minecraft:cherry_trapdoor': shapeBlock('trapdoor', 'cherry_planks', {
    zone: 'interior',
    layer: 'opaque',
  }),
  'minecraft:birch_fence': shapeBlock('fence', 'birch_planks'),
  'minecraft:birch_door': shapeBlock('door', 'oak_door', { zone: 'exterior', layer: 'cutout' }),
  'minecraft:cyan_stained_glass_pane': shapeBlock('pane', 'glass'),
  'minecraft:light_blue_stained_glass_pane': shapeBlock('pane', 'glass'),
  'minecraft:light_gray_stained_glass_pane': shapeBlock('pane', 'glass'),
  'minecraft:yellow_stained_glass_pane': shapeBlock('pane', 'glass'),
  'minecraft:lectern': shapeBlock('table', 'spruce_planks', { top: 'oak_planks', layer: 'opaque' }),
  'minecraft:brewing_stand': shapeBlock('pot', 'iron_bars', { interact: 'workstation' }),
  'minecraft:armor_stand': shapeBlock('chain', 'oak_planks'),
  'minecraft:oak_sign': shapeBlock('chain', 'oak_planks', SIGN),
  'minecraft:red_banner': shapeBlock('chain', 'carpet_red', BANNER),
};

const LEAF: BlockExtra = { layer: 'cutout', solidOpaque: false };

/** Species bark logs (opaque pillars) and `leaf_base.png` species cutout leaves. */
const TREE_CATALOG: Readonly<Record<string, BlockDescriptor>> = Object.fromEntries([
  ...TREE_BARK_BLOCKS.map((b) => [b.name, full(b.top, b.side, undefined, undefined, LOG)]),
  ...TREE_LEAF_BLOCKS.map((b) => [b.name, full(b.tile, b.tile, b.tile, b.tile, LEAF)]),
]);

export const AIR = 'minecraft:air';
/** Air has no surface: its tiles are never sampled (every consumer skips palette index 0). */
const AIR_DESCRIPTOR: BlockDescriptor = shapeBlock('air', 'stone');

const ALL_BLOCKS: ReadonlyMap<string, BlockDescriptor> = new Map(
  Object.entries({
    ...WOOD_CATALOG,
    ...STONE_CATALOG,
    ...INTERIOR_CATALOG,
    ...EXTENDED_CATALOG,
    ...TREE_CATALOG,
  }),
);

const LIT_FURNACES = new Set(['minecraft:furnace', 'minecraft:blast_furnace']);

/** Every block name in the closed catalog (air excluded). */
export const knownBlockNames = (): readonly string[] => [...ALL_BLOCKS.keys()];

/**
 * True when a structure block belongs to the interior overlay (furniture, torches, interior
 * lights, pressure plates, hanging chains/banners/signs) rather than the exterior terrain shell.
 */
export const isInteriorVoxelDescriptor = (desc: BlockDescriptor): boolean =>
  desc.furniture ||
  desc.shape === 'torch' ||
  desc.shape === 'chain' ||
  (desc.zone === 'interior' && desc.shape !== 'trapdoor');

/** True when translucent interior geometry can replace this block's native pane mesh. */
export const isGlazedPane = (desc: BlockDescriptor): boolean =>
  desc.shape === 'pane' && desc.glazed;

/** True when the block name of `state` has a catalog descriptor; air counts as known. */
export const isKnownBlockState = (state: string): boolean => {
  const { name } = parseBlockState(state);
  return name === AIR || ALL_BLOCKS.has(name);
};

/**
 * Resolves a block state against the closed catalog. Unknown names are a compiler
 * invariant violation: authored states are rejected by `structure.unknown-block`
 * before any consumer sees them.
 */
export const describeBlockState = (state: string): BlockDescriptor => {
  const parsed = parseBlockState(state);
  if (parsed.name === AIR) return AIR_DESCRIPTOR;
  const direct = ALL_BLOCKS.get(parsed.name);
  if (!direct) throw new Error(`Block "${parsed.name}" is not in the structure block catalog.`);
  if (direct.shape === 'door') {
    return Object.freeze({ ...direct, doorOpen: parsed.properties.open === 'true' });
  }
  if (LIT_FURNACES.has(parsed.name) && parsed.properties.lit === 'true') {
    return Object.freeze({
      ...direct,
      layer: 'emissive',
      emissive: 'furnace',
      light: true,
      front: 'furnace_lit',
    });
  }
  return direct;
};
