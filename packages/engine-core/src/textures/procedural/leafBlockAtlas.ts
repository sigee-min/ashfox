/**
 * Crisp 16x16-per-tile pixel-art cutout leaf block sheet (64x32, 4x2 grid).
 * Binary alpha in {0, 255} with ~28% open pixel pores, species tonal palettes,
 * and per-tile RGB dilation under transparent texels for clean edge/mip behavior.
 */

export const LEAF_TILE_PX = 16;
export const LEAF_ATLAS_COLS = 4;
export const LEAF_ATLAS_ROWS = 2;
export const LEAF_ATLAS_W = LEAF_TILE_PX * LEAF_ATLAS_COLS;
export const LEAF_ATLAS_H = LEAF_TILE_PX * LEAF_ATLAS_ROWS;

export const LEAF_SPECIES_IDS = ['oak', 'birch', 'conifer', 'palm', 'shrub', 'berry'] as const;
export type LeafBlockSpecies = (typeof LEAF_SPECIES_IDS)[number];

type RgbByte = readonly [number, number, number];

interface LeafTileSpec {
  readonly palette: Readonly<Record<string, RgbByte>>;
  readonly rows: readonly string[];
}

interface LeafBlockAtlas {
  readonly width: number;
  readonly height: number;
  readonly tilePx: number;
  readonly cols: number;
  readonly rows: number;
  readonly rgba: Uint8Array;
}

const OAK_TILE: LeafTileSpec = {
  palette: {
    d: [40, 74, 28],
    m: [62, 108, 42],
    l: [86, 138, 54],
    h: [114, 166, 68],
  },
  rows: [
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
};

const BIRCH_TILE: LeafTileSpec = {
  palette: {
    d: [78, 114, 42],
    m: [110, 152, 56],
    l: [142, 184, 72],
    h: [176, 212, 92],
  },
  rows: [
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
};

const CONIFER_TILE: LeafTileSpec = {
  palette: {
    d: [24, 52, 46],
    m: [36, 76, 66],
    l: [50, 98, 84],
    h: [68, 120, 100],
  },
  rows: [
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
};

const PALM_TILE: LeafTileSpec = {
  palette: {
    d: [50, 90, 26],
    m: [78, 132, 38],
    l: [108, 166, 52],
    h: [140, 196, 68],
  },
  rows: [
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
};

const SHRUB_TILE: LeafTileSpec = {
  palette: {
    d: [34, 66, 28],
    m: [52, 94, 40],
    l: [72, 122, 52],
    h: [94, 146, 66],
  },
  rows: [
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
};

const BERRY_TILE: LeafTileSpec = {
  palette: {
    d: [34, 66, 28],
    m: [52, 94, 40],
    l: [72, 122, 52],
    h: [94, 146, 66],
    b: [178, 26, 44],
    g: [236, 72, 90],
  },
  rows: [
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

const LEAF_TILE_SPECS: Readonly<Record<LeafBlockSpecies, LeafTileSpec>> = {
  oak: OAK_TILE,
  birch: BIRCH_TILE,
  conifer: CONIFER_TILE,
  palm: PALM_TILE,
  shrub: SHRUB_TILE,
  berry: BERRY_TILE,
};

const NEIGHBORS_8: readonly (readonly [number, number])[] = [
  [-1, 0],
  [1, 0],
  [0, -1],
  [0, 1],
  [-1, -1],
  [1, -1],
  [-1, 1],
  [1, 1],
];

const averageTileNeighborRgb = (
  snap: Uint8Array,
  x: number,
  y: number,
): readonly [number, number, number] | null => {
  let [sr, sg, sb, count] = [0, 0, 0, 0];
  for (const [dx, dy] of NEIGHBORS_8) {
    const nx = (x + dx + LEAF_TILE_PX) & (LEAF_TILE_PX - 1);
    const ny = (y + dy + LEAF_TILE_PX) & (LEAF_TILE_PX - 1);
    const off = (ny * LEAF_TILE_PX + nx) * 4;
    if (snap[off + 3]! === 0 && snap[off]! === 0 && snap[off + 1]! === 0 && snap[off + 2]! === 0) {
      continue;
    }
    sr += snap[off]!;
    sg += snap[off + 1]!;
    sb += snap[off + 2]!;
    count += 1;
  }
  return count > 0
    ? [Math.round(sr / count), Math.round(sg / count), Math.round(sb / count)]
    : null;
};

const dilateTileTransparentRgb = (tileRgba: Uint8Array): void => {
  const snap = new Uint8Array(tileRgba.length);
  for (let pass = 0; pass < 4; pass += 1) {
    snap.set(tileRgba);
    for (let y = 0; y < LEAF_TILE_PX; y += 1) {
      for (let x = 0; x < LEAF_TILE_PX; x += 1) {
        const off = (y * LEAF_TILE_PX + x) * 4;
        if (snap[off + 3]! > 0) continue;
        const avg = averageTileNeighborRgb(snap, x, y);
        if (!avg) continue;
        tileRgba[off] = avg[0];
        tileRgba[off + 1] = avg[1];
        tileRgba[off + 2] = avg[2];
      }
    }
  }
};

const rasterizeLeafTile = (spec: LeafTileSpec): Uint8Array => {
  const tile = new Uint8Array(LEAF_TILE_PX * LEAF_TILE_PX * 4);
  for (let y = 0; y < LEAF_TILE_PX; y += 1) {
    const row = spec.rows[y]!;
    for (let x = 0; x < LEAF_TILE_PX; x += 1) {
      const rgb = spec.palette[row[x]!];
      if (!rgb) continue;
      const off = (y * LEAF_TILE_PX + x) * 4;
      tile[off] = rgb[0];
      tile[off + 1] = rgb[1];
      tile[off + 2] = rgb[2];
      tile[off + 3] = 255;
    }
  }
  dilateTileTransparentRgb(tile);
  return tile;
};

/** Builds the deterministic 64x32 (4x2 of 16x16) pixel-art cutout leaf block atlas. */
export const buildLeafBlockAtlas = (): LeafBlockAtlas => {
  const rgba = new Uint8Array(LEAF_ATLAS_W * LEAF_ATLAS_H * 4);
  for (let i = 0; i < LEAF_SPECIES_IDS.length; i += 1) {
    const tile = rasterizeLeafTile(LEAF_TILE_SPECS[LEAF_SPECIES_IDS[i]!]!);
    const ox = (i % LEAF_ATLAS_COLS) * LEAF_TILE_PX;
    const oy = Math.floor(i / LEAF_ATLAS_COLS) * LEAF_TILE_PX;
    for (let y = 0; y < LEAF_TILE_PX; y += 1) {
      const srcOff = y * LEAF_TILE_PX * 4;
      const dstOff = ((oy + y) * LEAF_ATLAS_W + ox) * 4;
      rgba.set(tile.subarray(srcOff, srcOff + LEAF_TILE_PX * 4), dstOff);
    }
  }
  return {
    width: LEAF_ATLAS_W,
    height: LEAF_ATLAS_H,
    tilePx: LEAF_TILE_PX,
    cols: LEAF_ATLAS_COLS,
    rows: LEAF_ATLAS_ROWS,
    rgba,
  };
};
