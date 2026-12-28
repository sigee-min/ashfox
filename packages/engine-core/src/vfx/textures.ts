import { clamp01 } from '@ashfox/internal-contracts';
import { particleSprite } from '../../../library/sdk/spec/vfx';
import { valueNoise3d } from '../math/noise';
import { parseHexRgbBytes } from '../textures/color';
import type {
  VfxBlendMode,
  VfxEmitterSpec,
  VfxPalette,
  VfxTextureBuffer,
  VfxTextureSpec,
} from './contract';
import { burstLayout, isFragment } from './flipbook';
import { bindVfxSampler } from './sample';

/**
 * Straight-alpha coverage encoding, the single VFX texel alpha authority. Every VFX texture is
 * stored with straight (non-premultiplied) alpha, as glTF requires; runtimes multiply by alpha
 * exactly once in their blend state. `additive` shapes its glow through alpha (contribution
 * `rgb * coverage^0.72`) so soft edges stay luminous under `SRC_ALPHA, ONE` blending.
 */
const encodeVfxCoverageAlpha = (coverage01: number, blendMode: VfxBlendMode): number => {
  const a = clamp01(coverage01);
  return blendMode === 'additive' ? Math.pow(a, 0.72) : a;
};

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
      const offset = (y * width + x) * 4;
      const [r, g, b] = parseHexRgbBytes(sample.hex) ?? [0, 0, 0];
      rgba[offset] = r;
      rgba[offset + 1] = g;
      rgba[offset + 2] = b;
      rgba[offset + 3] = Math.max(
        0,
        Math.min(255, Math.round(encodeVfxCoverageAlpha(sample.alpha, spec.blendMode) * 255)),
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

/** Advect a seeded density field through four ages. Each cell duplicates its outside texels. */
function dustSheet(side: number, stride: number, seed: number) {
  const rgba = new Uint8Array(side * side * 4);
  const coord = (i: number) =>
    (2 * (Math.min(stride - 2, Math.max(1, i % stride)) - 0.5)) / (stride - 2) - 1;
  for (let y = 0; y < side; y++)
    for (let x = 0; x < side; x++) {
      const t = (Math.floor(x / stride) + 2 * Math.floor(y / stride)) / 3;
      const u = coord(x),
        v = coord(y);
      const a = valueNoise3d(3 * u, 3 * v + t, 0.8 * t, seed);
      const b = valueNoise3d(7 * u + a, 7 * v + t, 1 + t, seed);
      const c = valueNoise3d(16 * u + b, 16 * v + a, 2 + t, seed);
      const r = Math.hypot(u + 0.18 * a, v + 0.16 * b);
      const density = Math.min(
        1,
        Math.max(0, (0.87 - r) * 1.8 + 0.58 * a + 0.33 * b + 0.18 * c - 0.28 * t),
      );
      const i = (y * side + x) * 4;
      rgba.fill(205 + Math.round(42 * b), i, i + 3);
      rgba[i + 3] = Math.round(
        255 * density * Math.min(1, Math.max(0, (1 - Math.hypot(u, v)) * 5)),
      );
    }
  return rgba;
}
export function burstAtlas(emitter: VfxEmitterSpec, palette: VfxPalette) {
  const { side, stride } = burstLayout(emitter);
  if (emitter.texture)
    return synthesizeVfxTexture({ ...emitter.texture, width: side, height: side }, palette);
  const shape = emitter.particle;
  const rgba =
    shape === 'puff'
      ? dustSheet(side, stride, emitter.seed)
      : isFragment(shape)
        ? new Uint8Array(side * side * 4).fill(255)
        : particleSprite(shape, side);
  return { width: side, height: side, rgba };
}
