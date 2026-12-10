import { srgbChannelToLinear } from '../colorSpace';
import {
  LEAF_SPECIES_IDS,
  LEAF_TILE_PX,
  leafLayerHeight,
  rasterizeLeafSpeciesTile,
  type LeafBlockSpecies,
} from './leafBlockAtlas';
import { texel, type StructureTileFn } from './structureBase';

/** Structure tile id carrying one `leaf_base.png` species tile (`leaf_<species>`). */
export type LeafStructureTileId = `leaf_${LeafBlockSpecies}`;

export const leafStructureTileId = (species: LeafBlockSpecies): LeafStructureTileId =>
  `leaf_${species}`;

/**
 * Nearest-neighbour sampler over the canonical `rasterizeLeafSpeciesTile` pixels, so standalone
 * structure GLB cutout atlases reproduce the world `leaf_base.png` species tile exactly
 * (sRGB bytes round-trip through linear losslessly; binary alpha is preserved).
 */
const leafSpeciesSampler = (species: LeafBlockSpecies): StructureTileFn => {
  const tile = rasterizeLeafSpeciesTile(species);
  const lastPx = LEAF_TILE_PX - 1;
  return (u, v) => {
    const x = Math.min(lastPx, Math.max(0, Math.floor(u * LEAF_TILE_PX)));
    const y = Math.min(lastPx, Math.max(0, Math.floor(v * LEAF_TILE_PX)));
    const off = (y * LEAF_TILE_PX + x) * 4;
    const [r, g, b] = [tile[off]!, tile[off + 1]!, tile[off + 2]!];
    const alpha = tile[off + 3] === 255 ? 255 : 0;
    const luma = (r * 0.299 + g * 0.587 + b * 0.114) / 255;
    return texel(
      [srgbChannelToLinear(r / 255), srgbChannelToLinear(g / 255), srgbChannelToLinear(b / 255)],
      leafLayerHeight(species, x, y),
      0.82 - luma * 0.2,
      undefined,
      alpha,
    );
  };
};

/** One seed-invariant procedural structure sampler per `LeafBlockSpecies`, keyed by tile id. */
export const LEAF_STRUCTURE_SAMPLERS: Readonly<Record<LeafStructureTileId, StructureTileFn>> =
  Object.freeze(
    Object.fromEntries(
      LEAF_SPECIES_IDS.map((species) => [
        leafStructureTileId(species),
        leafSpeciesSampler(species),
      ]),
    ) as Record<LeafStructureTileId, StructureTileFn>,
  );
