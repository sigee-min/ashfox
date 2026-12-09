/**
 * Canonical 16x16 binary-alpha leaf tile sources: six authored pore patterns plus one
 * species palette and deterministic lattice transform per `LeafBlockSpecies` slot.
 */

export const LEAF_SPECIES_IDS = [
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
] as const;
export type LeafBlockSpecies = (typeof LEAF_SPECIES_IDS)[number];

export type RgbByte = readonly [number, number, number];

/** Pixel-lattice transform applied to an authored pore pattern (all preserve pore coverage). */
export type LeafTileTransform = 'none' | 'mirror' | 'flip' | 'transpose';

type PorePatternId = 'broad' | 'fine' | 'needle' | 'frond' | 'bush' | 'berry';

export interface LeafTileSpec {
  readonly pattern: readonly string[];
  readonly palette: Readonly<Record<string, RgbByte>>;
  readonly transform: LeafTileTransform;
}

const PORE_PATTERNS: Readonly<Record<PorePatternId, readonly string[]>> = {
  broad: [
    'dml.mhl.dml..hd.',
    'mh.mm.dmlh.dmm.l',
    '.dmh.dmhl.dmm.l.',
    'ml.dmh.mmhl.dm.m',
    'hldm..dmhlmm..hl',
    'dmh.mhl..dmh.mhd',
    '.dm.dmh.mhl.dmm.',
    'mhlmm..dmlmh.mmd',
    'dmmh.mhl.dmh..ml',
    '.dmh..dmhldmm.l.',
    'ml.dmh..dmhlm.dm',
    'hldmm.lmmd.dm.ld',
    'dmhl.dmh.mhl.dm.',
    '.dmmh..dm.dmh.m.',
    'mhl.dmmh.mhl.dm.',
    'dm.mhl.dmm.l.mh.',
  ],
  fine: [
    '.mlh.dml.hlm.dm.',
    'ml.dm.mlh.dml.md',
    'dml.hlm.dml.hlm.',
    '.hlmd..mlhdm.hl.',
    'ml.dmlh.dmlh.dm.',
    'hdm.ml.dm.mlhdm.',
    '.dml.hlmdm.dmlh.',
    'mlhdm.dmlh.mlh..',
    'dml.hlm.mlh.dml.',
    '.mlh.dml.hlmdm..',
    'hlmdm.mlh.dml.md',
    'dm.mlh.dmlh.dml.',
    '.hlm.dml.hlmdm.l',
    'ml.dm.hlm.ml.dmh',
    'dml.mlh.dml.hlm.',
    '.mlh.dm.mlh.dml.',
  ],
  needle: [
    'dml.hmd.dml.hmd.',
    'ml.md.dmlh.d.dml',
    '.dmlhm.ml.mdm.hd',
    'mhd.dmlh.dml.md.',
    'dmlh.d.dml.hmdm.',
    '.mlh.dmlhmd.dm.h',
    'dmdmlh..dmlhm.dm',
    'hlm.dmlh.dml.md.',
    '.dmlhm.dmlh.dm.h',
    'mlh.d.dmlh.d.dml',
    'dml.hmdm..hmd.mh',
    '.dmlhmd.dmlhmd..',
    'mhd.dmlh..dmlh.d',
    'dmlhm.dmlh.dml.h',
    '.mlhmd.dml.md.dm',
    'dm.dmlh..dml.hmd',
  ],
  frond: [
    'mlh.dmlh.mlh.dm.',
    'dml..mlh.dmlh.ml',
    '.mlhd.dmlh.mlhd.',
    'h.dmlh.mlh.dmlh.',
    'lh.mlhd.dm.h.mlh',
    'dml..mlh.dmlh.dm',
    '.dmlh.dmlh.mlhd.',
    'mlh.mlh.dm.h.ml.',
    'dmlh.dm.h.mlh.dm',
    '.mlhd.mlh.dmlhd.',
    'lh.dmlh.dml..mlh',
    'dmlh.mlhd.ml..dm',
    '.dmlh.mlh.dmlh..',
    'mlh.dml..mlhd.lh',
    'dmlh.mlh.dml..dm',
    '.mlh.dmlh.mlh.d.',
  ],
  bush: [
    'dmh..dmhl.dmhl.d',
    'mhlm..mhlmd.mh.m',
    '.dmhl..dmhlm.dmh',
    'hlm.dmh.d.dmhlm.',
    'dmhlm.mh.m.dmh.d',
    '.mhlm..dmhlm.mh.',
    'dm.dmhl..dmhl.dm',
    'mhlm.dmh.m.mhlm.',
    'dmhl..mhlmd.dmh.',
    '.dmhld.dmhlm.dm.',
    'hlm.dmhl.dmhl.hl',
    'dmhlm.mh.m.dmh.d',
    '.mhlmd.dmh.m.mhl',
    'dm.dmhl..dmhl.dm',
    'mhlm.dmhl.mhlm..',
    'dmh.mhlm..dmhl.m',
  ],
  berry: [
    'dmh..dmhl.dmhl.d',
    'mhlm..gbmd.mhlm.',
    '.dmhl..bbhlm.dmh',
    'hlm.dmh.d.dmhlm.',
    'dmhlm.mh.m.gbh.d',
    '.mhlm..dmhlm.bb.',
    'dm.gbhl..dmhl.dm',
    'mhlm.bbh.m.mhlm.',
    'dmhl..mhlmd.dmh.',
    '.dmhld.dmhlm.gb.',
    'hlm.dmhl.dmhl.bb',
    'dmhlm.gb.m.dmh.d',
    '.mhlmd.bbh.m.mhl',
    'dm.dmhl..dmhl.dm',
    'mhlm.dmhl.gbhm..',
    'dmh.mhlm..bbhl.m',
  ],
};

export const LEAF_TILE_SPECS: Readonly<Record<LeafBlockSpecies, LeafTileSpec>> = {
  oak: {
    pattern: PORE_PATTERNS.broad,
    palette: {
      d: [40, 74, 28],
      m: [62, 108, 42],
      l: [86, 138, 54],
      h: [114, 166, 68],
    },
    transform: 'none',
  },
  birch: {
    pattern: PORE_PATTERNS.fine,
    palette: {
      d: [78, 114, 42],
      m: [110, 152, 56],
      l: [142, 184, 72],
      h: [176, 212, 92],
    },
    transform: 'none',
  },
  conifer: {
    pattern: PORE_PATTERNS.needle,
    palette: {
      d: [24, 52, 46],
      m: [36, 76, 66],
      l: [50, 98, 84],
      h: [68, 120, 100],
    },
    transform: 'none',
  },
  palm: {
    pattern: PORE_PATTERNS.frond,
    palette: {
      d: [50, 90, 26],
      m: [78, 132, 38],
      l: [108, 166, 52],
      h: [140, 196, 68],
    },
    transform: 'none',
  },
  shrub: {
    pattern: PORE_PATTERNS.bush,
    palette: {
      d: [34, 66, 28],
      m: [52, 94, 40],
      l: [72, 122, 52],
      h: [94, 146, 66],
    },
    transform: 'none',
  },
  berry: {
    pattern: PORE_PATTERNS.berry,
    palette: {
      d: [34, 66, 28],
      m: [52, 94, 40],
      l: [72, 122, 52],
      h: [94, 146, 66],
      b: [178, 26, 44],
      g: [236, 72, 90],
    },
    transform: 'none',
  },
  willow: {
    pattern: PORE_PATTERNS.frond,
    palette: {
      d: [58, 96, 40],
      m: [86, 128, 52],
      l: [116, 158, 66],
      h: [148, 186, 84],
    },
    transform: 'transpose',
  },
  sakura: {
    pattern: PORE_PATTERNS.berry,
    palette: {
      d: [176, 92, 118],
      m: [214, 132, 158],
      l: [238, 170, 190],
      h: [252, 206, 218],
      b: [122, 72, 62],
      g: [255, 236, 242],
    },
    transform: 'mirror',
  },
  maple_autumn: {
    pattern: PORE_PATTERNS.bush,
    palette: {
      d: [128, 36, 22],
      m: [176, 58, 28],
      l: [212, 96, 34],
      h: [236, 148, 52],
    },
    transform: 'mirror',
  },
  spruce_snow: {
    pattern: PORE_PATTERNS.needle,
    palette: {
      d: [22, 48, 44],
      m: [34, 70, 62],
      l: [214, 226, 232],
      h: [244, 248, 252],
    },
    transform: 'mirror',
  },
  larch_gold: {
    pattern: PORE_PATTERNS.needle,
    palette: {
      d: [138, 96, 24],
      m: [178, 132, 34],
      l: [210, 166, 52],
      h: [236, 200, 84],
    },
    transform: 'transpose',
  },
  linden_urban: {
    pattern: PORE_PATTERNS.broad,
    palette: {
      d: [46, 86, 34],
      m: [70, 118, 46],
      l: [98, 148, 58],
      h: [128, 176, 74],
    },
    transform: 'mirror',
  },
  cypress: {
    pattern: PORE_PATTERNS.needle,
    palette: {
      d: [18, 40, 30],
      m: [28, 58, 42],
      l: [40, 76, 54],
      h: [56, 94, 66],
    },
    transform: 'flip',
  },
  acacia: {
    pattern: PORE_PATTERNS.frond,
    palette: {
      d: [74, 92, 34],
      m: [104, 124, 46],
      l: [134, 150, 60],
      h: [164, 174, 80],
    },
    transform: 'mirror',
  },
  moss_vine: {
    pattern: PORE_PATTERNS.bush,
    palette: {
      d: [36, 62, 22],
      m: [60, 92, 30],
      l: [88, 120, 38],
      h: [120, 148, 52],
    },
    transform: 'transpose',
  },
  ginkgo_gold: {
    pattern: PORE_PATTERNS.fine,
    palette: {
      d: [170, 130, 20],
      m: [206, 168, 34],
      l: [230, 198, 60],
      h: [248, 224, 104],
    },
    transform: 'mirror',
  },
};
