import type { WorldProduct } from '../../../../compiler/world/contract';
import { clamp01 } from '@ashfox/internal-contracts';
import { pushQuadFlat, type GreedyMeshBuffers } from './worldBuffer';

const emitFlatCanopyQuad = (
  buf: GreedyMeshBuffers,
  x0: number,
  x1: number,
  y: number,
  z0: number,
  z1: number,
  r: number,
  g: number,
  b: number,
  alpha: number,
): void => {
  pushQuadFlat(
    buf,
    x0,
    y,
    z0,
    x0,
    y,
    z1,
    x1,
    y,
    z1,
    x1,
    y,
    z0,
    0,
    1,
    0,
    0,
    0,
    0,
    1,
    1,
    1,
    1,
    0,
    1,
    1,
    1,
    1,
    r,
    g,
    b,
    alpha,
  );
};

const emitValleyMistQuad = (
  buf: GreedyMeshBuffers,
  half: number,
  y: number,
  density: number,
): void => {
  const mistAlpha = clamp01(density);
  const tint = 0.86 + mistAlpha * 0.14;
  emitFlatCanopyQuad(buf, -half, half, y, -half, half, 0.9 * tint, 0.94 * tint, 1, mistAlpha);
};

/** Emits optional 1-draw-call valley-mist sheet when declared (clouds hard-cut to zero). */
export const buildDeclaredCanopyMesh = (product: WorldProduct): GreedyMeshBuffers | null => {
  const { valleyMist } = product.look;
  if (!valleyMist || valleyMist.density <= 0) return null;
  const buf: GreedyMeshBuffers = {
    positions: [],
    normals: [],
    uvs: [],
    colors: [],
    indices: [],
  };
  const half = product.heightfield.size * 0.5;
  emitValleyMistQuad(buf, half, valleyMist.altitude, valleyMist.density);
  return buf.indices.length > 0 ? buf : null;
};
