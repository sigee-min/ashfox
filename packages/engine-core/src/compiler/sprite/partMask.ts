import type { MirrorMode, SpriteMask } from '../../project/sprite/contract';
import { maskCanvasBounds, prepareMaskSdf } from '../../textures/shape/sdf';
import { rasterizeSdfLayer, type RasterizedSdf, type SdfScratchBuffers } from './shapes';
import { SDF_EDGE_BAND } from './track';

/** Evaluates a compound SpriteMask into a full RasterizedSdf layer. */
export const rasterizePartMaskSdf = (
  mask: SpriteMask,
  width: number,
  height: number,
  atX: number,
  atY: number,
  scale: number,
  mirror: MirrorMode,
  clipField: Float32Array | null = null,
  inset = 0,
  feather = 0,
  scratch?: SdfScratchBuffers,
  retainSdf = false,
  fullSdfDomain = false,
): RasterizedSdf => {
  const [left, top, right, bottom] = maskCanvasBounds(mask, atX, atY, scale);
  const pad = SDF_EDGE_BAND + feather;
  const evalMask = prepareMaskSdf(mask, atX, atY, scale, mirror);
  const paintBounds = [left - pad, top - pad, right + pad, bottom + pad] as const;
  return rasterizeSdfLayer(
    evalMask,
    width,
    height,
    paintBounds,
    clipField,
    inset,
    feather,
    mask.shapes.some(({ mode, shape }) => mode === 'add' && shape.kind === 'blade'),
    scratch,
    retainSdf,
    fullSdfDomain,
    scale,
  );
};
