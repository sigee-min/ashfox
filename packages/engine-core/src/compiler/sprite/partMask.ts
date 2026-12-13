import type { MirrorMode, SpriteMask } from '../../project/sprite/contract';
import { prepareMaskSdf } from '../../textures/shape/sdf';
import { rasterizeSdfLayer, type RasterizedSdf, type SdfScratchBuffers } from './shapes';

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
  const pad = Math.ceil(feather) + 4;
  const evalMask = prepareMaskSdf(mask, atX, atY, scale, mirror);
  const paintBounds = [
    atX - pad,
    atY - pad,
    atX + mask.width * scale + pad,
    atY + mask.height * scale + pad,
  ] as const;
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
