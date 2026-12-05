/**
 * G1 side-face check: a 1 m wall quad must show the tile its layer depth calls for under the
 * column's top tile, in the variant and U mirror the world block hash picks for that block. The
 * layer rule and the front-facing U direction are re-derived here, apart from the exporter.
 */
import type { WorldProduct } from '../../src/compiler/world/contract';
import {
  ATLAS_SLOT_ALBEDO,
  ATLAS_TILE_UV_RECTS,
  atlasTileIndex,
  atlasVariantSlot,
} from '../../src/export/targets/gltf/world/worldAtlas';
import {
  familyWindow,
  TERRAIN_TILE_FAMILIES,
} from '../../src/export/targets/gltf/world/worldAtlasPbr';
import { blockVariant, worldBlockHash } from '../../src/export/targets/gltf/world/worldBlockHash';
import { resolveColumnSurface } from '../../src/export/targets/gltf/world/worldSurfaceTable';
import { isWaterCell, worldGridIndex } from '../../src/compiler/world/walkability';
import { sampleVoxelColumnWater } from '../../src/export/targets/gltf/world/worldColumns';
import type { BlockMesh, FaceRect } from './blockglb';

const UV_EPS = 1e-5;
const T = atlasTileIndex;

/** Base tile (not albedo slot) of the top block at integer height `y` centred on (wx, wz). */
const topBaseTileAt = (product: WorldProduct, wx: number, wz: number, y: number): number => {
  const hf = product.heightfield;
  const grid = (w: number) =>
    Math.min(hf.gridSize - 1, Math.max(0, Math.round((w + hf.size * 0.5) / hf.cellSize)));
  const idx = grid(wz) * hf.gridSize + grid(wx);
  const block = { wx, wz, y, seed: product.source.terrain.seed };
  return resolveColumnSurface(hf, idx, block).tileIdx;
};

const ALPINE_CLIFF = TERRAIN_TILE_FAMILIES.alpine_cliff.map(T);
const DARK_BASALT = TERRAIN_TILE_FAMILIES.dark_basalt.map(T);

/** Terrain design 2-2: lip/cap on the top layer, mid-strata for 3 layers under soil, snow, or sand, then stone. */
const expectedSideTile = (
  top: number,
  depth: number,
  dir: 1 | -1,
  col: number,
  rowUp: number,
): number => {
  if (top === T('terracotta')) return top;
  if (top === DARK_BASALT[0] || top === T('volcanic_ash')) {
    return DARK_BASALT[familyWindow(dir, col, rowUp)]!;
  }
  if (top === T('beach_sand') && depth < 4) {
    return depth >= 1 ? T('terracotta') : T('beach_sand');
  }
  const soil = [T('grass_top'), T('moss'), T('dirt'), T('dirt_path'), T('snow_top')];
  if (!soil.includes(top) || depth >= 4) return ALPINE_CLIFF[familyWindow(dir, col, rowUp)]!;
  if (depth >= 1 || top === T('dirt') || top === T('dirt_path')) return T('dirt');
  return top === T('snow_top') ? T('snow_lip') : T('grass_lip');
};

export interface SideCheck {
  readonly tile: number;
  readonly hash: number;
}

/**
 * Checks one unit wall quad. `topOf` gives the top height of the column at an integer cell (from
 * the same mesh's top faces); walls of cells without a top in this mesh are skipped. `seen`
 * collects `side:tile:mirror` keys so callers can prove the check covers lips, dirt, stone and
 * both mirror states.
 */
const isTurf = (tile: number): boolean => tile === T('grass_top') || tile === T('moss');

const isConnectedTurfStep = (
  product: WorldProduct,
  top: number,
  h: number,
  nx: number,
  nz: number,
  topOf: (x: number, z: number) => number | undefined,
): boolean => {
  if (!isTurf(top)) return false;
  const hf = product.heightfield;
  const half = hf.size * 0.5;
  if (nx < -half || nx >= half || nz < -half || nz >= half) return false;
  const nh = topOf(nx, nz) ?? sampleVoxelColumnWater(product, nx + 0.5, nz + 0.5).height;
  if (h - nh > 1.25) return false;
  const idx = worldGridIndex(hf, nx + 0.5, nz + 0.5);
  if (isWaterCell(hf.heights, hf.waterLevel, hf.seaLevel, idx)) return false;
  return isTurf(topBaseTileAt(product, nx + 0.5, nz + 0.5, nh - 1));
};

export const sideQuadMismatch = (
  product: WorldProduct,
  mesh: BlockMesh,
  corners: readonly number[],
  rect: FaceRect,
  renderedSlot: number,
  topOf: (x: number, z: number) => number | undefined,
  seen?: Set<string>,
): SideCheck => {
  const a = rect.axis as 0 | 2;
  const along = a === 0 ? 2 : 0;
  const sign = mesh.normals[corners[0]! * 3 + a]! > 0 ? 1 : -1;
  const across = Math.round(rect.plane) - (sign > 0 ? 1 : 0);
  const s0 = Math.round(rect.min[along]!);
  const y = Math.round(rect.min[1]);
  const [x, z] = a === 0 ? [across, s0] : [s0, across];
  const h = topOf(x, z);
  if (h === undefined) return { tile: 0, hash: 0 };
  const top = topBaseTileAt(product, x + 0.5, z + 0.5, h - 1);
  const [nx, nz] = a === 0 ? [x + sign, z] : [x, z + sign];
  const dir: 1 | -1 = (a === 0) === sign > 0 ? -1 : 1;
  const tile =
    h - 1 - y === 0 && isConnectedTurfStep(product, top, h, nx, nz, topOf)
      ? top
      : expectedSideTile(top, h - 1 - y, dir, s0, y);
  const hash = worldBlockHash(x, y, z, product.source.terrain.seed);
  if (ATLAS_SLOT_ALBEDO[renderedSlot] !== tile) return { tile: 1, hash: 0 };
  const slot = atlasVariantSlot(tile, blockVariant(hash));
  if (slot !== renderedSlot) return { tile: 0, hash: 1 };
  seen?.add(`side:${tile}:0`);
  // Front-facing tile u runs to the viewer's right: (-normal) x up.
  const right = a === 0 ? [0, 0, -sign] : [sign, 0, 0];
  const proj = corners.map(
    (v) => mesh.positions[v * 3]! * right[0]! + mesh.positions[v * 3 + 2]! * right[2]!,
  );
  const lo = Math.min(...proj);
  const [u0, v0, u1, v1] = [0, 1, 2, 3].map((k) => ATLAS_TILE_UV_RECTS[slot * 4 + k]!);
  let bad = 0;
  corners.forEach((v, i) => {
    const ua = proj[i]! - lo;
    const vb = 1 - (mesh.positions[v * 3 + 1]! - y);
    const du = Math.abs(mesh.uvs[v * 2]! - (u0! + (u1! - u0!) * ua));
    const dv = Math.abs(mesh.uvs[v * 2 + 1]! - (v0! + (v1! - v0!) * vb));
    if (du > UV_EPS || dv > UV_EPS) bad = 1;
  });
  return { tile: 0, hash: bad };
};
