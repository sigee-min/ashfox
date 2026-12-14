export const LEAF_SPECIES_IDS = Object.freeze([
  'oak',
  'birch',
  'conifer',
  'palm',
  'shrub',
  'berry',
  'willow',
  'sakura',
  'maple_autumn',
  'spruce_snow',
  'larch_gold',
  'linden_urban',
  'cypress',
  'acacia',
  'moss_vine',
  'ginkgo_gold',
] as const);
export type LeafBlockSpecies = (typeof LEAF_SPECIES_IDS)[number];
export type LeafStructureTileId = `leaf_${LeafBlockSpecies}`;

export const leafStructureTileId = (species: LeafBlockSpecies): LeafStructureTileId =>
  `leaf_${species}`;
