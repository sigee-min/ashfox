import { hexToRgb01 } from '../textures/oklch';
import type { VfxPalette, VfxTextureBuffer, VfxTextureSpec } from './contract';
import { encodeVfxCoverageAlpha, writeVfxRgbaPixel } from './oklch';
import { bindVfxSampler } from './sample';

/** The single raster-size authority shared by synthesis and the pre-bake budget preflight. */
export const planVfxRasterSize = (
  spec: Pick<VfxTextureSpec, 'width' | 'height'>,
): { readonly width: number; readonly height: number } => ({
  width: Math.max(8, Math.min(512, Math.round(spec.width))),
  height: Math.max(8, Math.min(512, Math.round(spec.height))),
});

/**
 * Synthesize a deterministic 8-bit soft-alpha (0..255) painterly VFX RGBA buffer
 * with straight alpha (see `encodeVfxCoverageAlpha`), as vanilla glTF viewers expect.
 */
export const synthesizeVfxTexture = (
  spec: VfxTextureSpec,
  palette: VfxPalette,
): VfxTextureBuffer => {
  const { width, height } = planVfxRasterSize(spec);
  const rgba = new Uint8Array(width * height * 4);
  const sampleAt = bindVfxSampler(spec.program, palette);
  for (let y = 0; y < height; y += 1) {
    const v = (y + 0.5) / height;
    for (let x = 0; x < width; x += 1) {
      const u = (x + 0.5) / width;
      let sample;
      try {
        sample = sampleAt(u, v);
      } catch (error) {
        const at = `VFX texture "${spec.name}" at texel (${x}, ${y})`;
        throw new RangeError(`${at}: ${(error as Error).message}.`);
      }
      writeVfxRgbaPixel(
        rgba,
        (y * width + x) * 4,
        hexToRgb01(sample.hex),
        encodeVfxCoverageAlpha(sample.alpha, spec.blendMode),
      );
    }
  }
  return Object.freeze({
    name: spec.name,
    width,
    height,
    rgba,
    alphaMode: 'soft',
    blendMode: spec.blendMode,
    extras: Object.freeze({
      ashfoxBlendMode: spec.blendMode,
      ashfoxUnlit: true as const,
    }),
  });
};
