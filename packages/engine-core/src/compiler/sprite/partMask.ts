import type { MirrorMode, SpriteMask } from '../../project/sprite/contract';
import { prepareMaskSdf, type PreparedShapeEval } from './sdf';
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
  sampleMask?: PreparedShapeEval,
): RasterizedSdf => {
  const pad = Math.ceil(feather) + 4;
  const evalMask: PreparedShapeEval = sampleMask
    ? (px, py) => {
        const sample = sampleMask((px - atX) / scale, (py - atY) / scale);
        return { ...sample, dist: sample.dist * scale };
      }
    : prepareMaskSdf(mask, atX, atY, scale, mirror);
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
    false,
    scratch,
    retainSdf,
    fullSdfDomain,
  );
};
