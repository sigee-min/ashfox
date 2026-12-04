import { clamp01 } from '@ashfox/internal-contracts';
import { hexToOklch, mixOklabHex } from '../textures/oklch';
import type { VfxBlendMode, VfxPalette, VfxPaletteRole } from './contract';

const toByte = (v: number): number => Math.max(0, Math.min(255, Math.round(clamp01(v) * 255)));

/** Resolve a 4-role VFX palette color hex string. */
export const resolvePaletteHex = (palette: VfxPalette, role: VfxPaletteRole): string =>
  palette[role];

/** Sample a multi-stop palette role ramp (OKLab blend) at normalized t in [0..1]. */
const samplePaletteRampHex = (
  palette: VfxPalette,
  roles: readonly VfxPaletteRole[],
  t: number,
): string => {
  if (roles.length === 0) return palette.core;
  if (roles.length === 1) return palette[roles[0]!];
  const u = clamp01(t) * (roles.length - 1);
  const idx = Math.min(roles.length - 2, Math.floor(u));
  const localT = u - idx;
  return mixOklabHex(palette[roles[idx]!], palette[roles[idx + 1]!], localT);
};

/** One colour-over-life stop: normalized age and the sampled hex. */
interface PaletteRampStop {
  readonly t: number;
  readonly hex: string;
}

/**
 * The one colour-over-life sampling every VFX target ships: two stops per role, each
 * sampled with `samplePaletteRampHex`. Targets that interpolate linearly between
 * keys (Bedrock tinting, baked GLB colours) receive identical pre-sampled stops.
 */
export const paletteRampStops = (
  palette: VfxPalette,
  roles: readonly VfxPaletteRole[],
): readonly PaletteRampStop[] => {
  const count = Math.max(2, roles.length * 2);
  const out: PaletteRampStop[] = [];
  for (let i = 0; i < count; i += 1) {
    const t = i / (count - 1);
    out.push(Object.freeze({ t, hex: samplePaletteRampHex(palette, roles, t) }));
  }
  return Object.freeze(out);
};

/**
 * Straight-alpha coverage encoding, the single VFX texel alpha authority. Every VFX texture is
 * stored with straight (non-premultiplied) alpha, as glTF requires; runtimes multiply by alpha
 * exactly once in their blend state. `additive` shapes its glow through alpha (contribution
 * `rgb * coverage^0.72`) so soft edges stay luminous under `SRC_ALPHA, ONE` blending.
 */
export const encodeVfxCoverageAlpha = (coverage01: number, blendMode: VfxBlendMode): number => {
  const a = clamp01(coverage01);
  return blendMode === 'additive' ? Math.pow(a, 0.72) : a;
};

/** Write one straight-alpha RGBA texel; color is kept under zero alpha so filtering never fringes. */
export const writeVfxRgbaPixel = (
  rgba: Uint8Array,
  offset: number,
  rgb01: readonly [number, number, number],
  alpha01: number,
): void => {
  rgba[offset] = toByte(rgb01[0]);
  rgba[offset + 1] = toByte(rgb01[1]);
  rgba[offset + 2] = toByte(rgb01[2]);
  rgba[offset + 3] = toByte(alpha01);
};

interface PaletteContrastMetrics {
  readonly coreL: number;
  readonly midL: number;
  readonly edgeL: number;
  readonly smokeL: number;
  readonly midChroma: number;
  readonly coreToMidDeltaL: number;
  readonly midToEdgeDeltaL: number;
}

/** Measure OKLCH perceptual lightness & chroma separation across a 4-role VFX palette. */
export const measurePaletteContrast = (palette: VfxPalette): PaletteContrastMetrics => {
  const core = hexToOklch(palette.core);
  const mid = hexToOklch(palette.mid);
  const edge = hexToOklch(palette.edge);
  const smoke = hexToOklch(palette.smoke);
  return {
    coreL: core.l,
    midL: mid.l,
    edgeL: edge.l,
    smokeL: smoke.l,
    midChroma: mid.c,
    coreToMidDeltaL: core.l - mid.l,
    midToEdgeDeltaL: mid.l - edge.l,
  };
};
