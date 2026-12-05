import type { WorldProduct } from '../../../../compiler/world/contract';
import { encodeCanonicalPng } from '../../../../textures/textureRecipe/png';
import { createCanonicalTextureRaster } from '../../../../textures/textureRecipe/raster';
import {
  ATLAS_TILE_ORIENTABLE,
  atlasSlotRoughness,
  atlasTopFootprint,
  atlasVariantSlot,
} from './worldAtlas';
import { blockOrientation, blockVariant, worldBlockHash } from './worldBlockHash';
import { chunkLodSteps } from './worldBorder';
import {
  ensureChunkColumnScratch,
  fillChunkColumnScratch,
  type ChunkColumnScratch,
} from './worldColumns';
import { pushTerrainQuad, type TerrainMeshBuffers } from './worldBuffer';

/**
 * Texels per LOD0 block edge in a chunk's macro texture. LOD1 shows a block at about 10 px or
 * less, so 4 texels keep every block's own colour without carrying tile detail no one sees.
 */
const MACRO_TEXELS_PER_BLOCK = 4;

/** World-linear UV frame of a chunk's macro texture: u, v = (x, z) minus origin, times scale. */
export interface MacroUvFrame {
  readonly originX: number;
  readonly originZ: number;
  readonly uvPerM: number;
}

interface ChunkMacroTexture {
  readonly png: Uint8Array;
  readonly frame: MacroUvFrame;
  /** Mean roughness of the tiles the chunk's tops show. */
  readonly roughness: number;
}

const nextPow2 = (v: number): number => {
  let p = 1;
  while (p < v) p *= 2;
  return p;
};

/** Footprint slot the LOD0 top block of cell `idx` shows: its hashed variant and orientation. */
const blockTopFootprint = (
  cells: ChunkColumnScratch,
  idx: number,
  wx: number,
  wz: number,
): { readonly rgb: Uint8Array; readonly slot: number } => {
  const slot = cells.slots[idx]!;
  const hash = worldBlockHash(wx, cells.heights[idx]! - 1, wz, cells.seed);
  const orient = ATLAS_TILE_ORIENTABLE[slot] === 1 ? blockOrientation(hash) : 0;
  const shown = atlasVariantSlot(slot, blockVariant(hash));
  return { rgb: atlasTopFootprint(shown, orient, MACRO_TEXELS_PER_BLOCK), slot: shown };
};

/** Writes one block's `tpb x tpb` RGB footprint at block (x, z) of a `size`-wide RGBA image. */
const writeFootprint = (rgba: Uint8Array, size: number, x: number, z: number, rgb: Uint8Array) => {
  const tpb = MACRO_TEXELS_PER_BLOCK;
  const xBase = x * tpb;
  const zBase = z * tpb;
  for (let j = 0; j < tpb; j += 1) {
    const rowOff = (zBase + j) * size + xBase;
    for (let i = 0; i < tpb; i += 1) {
      const f = (j * tpb + i) * 3;
      const dst = (rowOff + i) * 4;
      rgba[dst] = rgb[f]!;
      rgba[dst + 1] = rgb[f + 1]!;
      rgba[dst + 2] = rgb[f + 2]!;
      rgba[dst + 3] = 255;
    }
  }
};

/** Repeats the last used row and column of the image out to its power-of-two edge. */
const padToEdge = (rgba: Uint8Array, size: number, used: number): void => {
  if (used >= size) return;
  const stride = size * 4;
  for (let y = 0; y < used; y += 1) {
    const rowStart = y * stride;
    const edgeSrc = rowStart + (used - 1) * 4;
    for (let x = used; x < size; x += 1) {
      rgba.copyWithin(rowStart + x * 4, edgeSrc, edgeSrc + 4);
    }
  }
  const lastRow = (used - 1) * stride;
  for (let y = used; y < size; y += 1) {
    rgba.copyWithin(y * stride, lastRow, lastRow + stride);
  }
};

/**
 * Bakes the top-down macro texture LOD1 and LOD2 tops sample: every LOD0 top block, with the
 * same hashed variant and orientation LOD0 shows, box-filtered to `MACRO_TEXELS_PER_BLOCK` texels
 * a side. Coarse tops then show the blocks under them, so a LOD switch keeps each block's colour.
 * The power-of-two image repeats its last row and column past the chunk (clamped sampling).
 */
export const bakeChunkMacroTexture = (
  product: WorldProduct,
  originX: number,
  originZ: number,
  scratch?: ChunkColumnScratch,
): ChunkMacroTexture => {
  const hf = product.heightfield;
  const step = chunkLodSteps(hf)[0]!;
  const n = Math.max(1, Math.round(hf.chunkSize / step));
  const used = n * MACRO_TEXELS_PER_BLOCK;
  const size = nextPow2(used);
  const cells = ensureChunkColumnScratch(scratch ?? null, n * n);
  fillChunkColumnScratch(product, originX, originZ, step, n, cells);
  const rgba = new Uint8Array(size * size * 4);
  let roughness = 0;
  for (let z = 0; z < n; z += 1) {
    for (let x = 0; x < n; x += 1) {
      const fp = blockTopFootprint(cells, z * n + x, originX + x * step, originZ + z * step);
      roughness += atlasSlotRoughness(fp.slot);
      writeFootprint(rgba, size, x, z, fp.rgb);
    }
  }
  padToEdge(rgba, size, used);
  return {
    png: encodeCanonicalPng(createCanonicalTextureRaster(size, size, rgba)),
    frame: { originX, originZ, uvPerM: used / size / hf.chunkSize },
    roughness: roughness / (n * n),
  };
};

/** One coarse top quad from (x0, z0) to (x1, z1) at height `h`, UV-mapped on the macro frame. */
export const pushMacroTopQuad = (
  buf: TerrainMeshBuffers,
  frame: MacroUvFrame,
  x0: number,
  z0: number,
  x1: number,
  z1: number,
  h: number,
): void => {
  const [u0, u1] = [(x0 - frame.originX) * frame.uvPerM, (x1 - frame.originX) * frame.uvPerM];
  const [v0, v1] = [(z0 - frame.originZ) * frame.uvPerM, (z1 - frame.originZ) * frame.uvPerM];
  pushTerrainQuad(
    buf,
    [x0, h, z0, x0, h, z1, x1, h, z1, x1, h, z0],
    [0, 1, 0],
    [u0, v0, u0, v1, u1, v1, u1, v0],
  );
};
