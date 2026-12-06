import { DEFAULT_ASHFOX_SETTINGS, type BlockTilePx } from '../../../../settings';
import {
  synthesizeProceduralPropTile,
  type ProceduralSurface,
} from '../../../../textures/procedural';

export const PROP_SURFACE_ROLES = [
  'prop_bark',
  'prop_bark_top',
  'prop_bark_pale',
  'prop_leaf_broad',
  'prop_leaf_birch',
  'prop_leaf_needle',
  'prop_leaf_frond',
  'prop_moss_rock',
  'prop_stone_cut',
  'prop_wood_plank',
  'prop_thatch',
  'prop_cloth',
  'prop_metal',
  'prop_glass_glow',
  'prop_soil',
  'prop_water',
] as const;

export type PropSurfaceRole = (typeof PROP_SURFACE_ROLES)[number];

/** Synthesizes a periodic continuous-math PBR prop role surface at `size` resolution. */
export const synthesizePropTileSurface = (
  role: PropSurfaceRole,
  size: BlockTilePx = DEFAULT_ASHFOX_SETTINGS.blocks.tilePx,
): ProceduralSurface => synthesizeProceduralPropTile(role, size);
