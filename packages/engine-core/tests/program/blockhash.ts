/**
 * G1 hash check: an up-facing terrain quad must show the atlas variant and orientation that the
 * world block hash picks for the block at its tile's minimum corner. The square orientations are
 * re-derived here as centred mirror-then-quarter-turn vectors, apart from the exporter's UV code.
 */
import type { WorldProduct } from '../../src/compiler/world/contract';
import {
  ATLAS_SLOT_ALBEDO,
  ATLAS_TILE_ORIENTABLE,
  ATLAS_TILE_UV_RECTS,
  atlasVariantSlot,
} from '../../src/export/targets/gltf/world/worldAtlas';
import {
  blockOrientation,
  blockVariant,
  worldBlockHash,
} from '../../src/export/targets/gltf/world/worldBlockHash';
import type { BlockMesh, FaceRect } from './blockglb';

const UV_EPS = 1e-5;

const orient = (a: number, b: number, o: number): readonly [number, number] => {
  let [x, y] = [o & 4 ? 0.5 - a : a - 0.5, b - 0.5];
  for (let k = 0; k < (o & 3); k += 1) [x, y] = [y, -x];
  return [x + 0.5, y + 0.5];
};

/**
 * 1 when an up-facing quad's UVs differ from its world-hash variant slot and orientation; `seen`
 * collects the `variant:orientation` pairs checked, so callers can prove the check is not vacuous.
 */
export const topQuadHashMismatch = (
  product: WorldProduct,
  mesh: BlockMesh,
  corners: readonly number[],
  rect: FaceRect,
  renderedSlot: number,
  tileM: number,
  seen?: Set<string>,
): number => {
  const tileOrigin = (c: number) => Math.floor((rect.min[c]! + rect.max[c]!) / 2 / tileM) * tileM;
  const [x0, z0] = [tileOrigin(0), tileOrigin(2)];
  const hash = worldBlockHash(x0, Math.round(rect.max[1]) - 1, z0, product.source.terrain.seed);
  const albedo = ATLAS_SLOT_ALBEDO[renderedSlot] ?? 0;
  const slot = atlasVariantSlot(albedo, blockVariant(hash));
  const o = ATLAS_TILE_ORIENTABLE[albedo] === 1 ? blockOrientation(hash) : 0;
  seen?.add(`${blockVariant(hash)}:${o}`);
  const [u0, v0, u1, v1] = [0, 1, 2, 3].map((k) => ATLAS_TILE_UV_RECTS[slot * 4 + k]!);
  for (const v of corners) {
    const a = (mesh.positions[v * 3]! - x0) / tileM;
    const b = (mesh.positions[v * 3 + 2]! - z0) / tileM;
    const [ra, rb] = orient(a, b, o);
    const du = Math.abs(mesh.uvs[v * 2]! - (u0! + (u1! - u0!) * ra));
    const dv = Math.abs(mesh.uvs[v * 2 + 1]! - (v0! + (v1! - v0!) * rb));
    if (du > UV_EPS || dv > UV_EPS) return 1;
  }
  return 0;
};
