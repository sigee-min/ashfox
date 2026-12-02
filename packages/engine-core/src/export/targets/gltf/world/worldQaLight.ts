import type { WorldProduct } from '../../../../compiler/world/contract';
import { clamp01 } from '../../../../compiler/world/noise';
import type { WorldAtmospherePreset } from '../../../../project/world/contract';

export interface WorldLightPreset {
  readonly zenithRgb: readonly [number, number, number];
  readonly horizonRgb: readonly [number, number, number];
  readonly sunHaloRgb: readonly [number, number, number];
  readonly cloudRgb: readonly [number, number, number];
  readonly sunKeyRgb: readonly [number, number, number];
  readonly ambientShadowRgb: readonly [number, number, number];
  readonly horizonGlowStrength: number;
  readonly fogWarmMix: number;
}

const GOLDEN_KEY_RGB: readonly [number, number, number] = [1.0, 184 / 255, 108 / 255];

export const WORLD_LIGHT_PRESETS: Readonly<Record<WorldAtmospherePreset, WorldLightPreset>> = {
  golden_hour: {
    zenithRgb: [66, 84, 134],
    horizonRgb: [255, 184, 108],
    sunHaloRgb: [255, 206, 132],
    cloudRgb: [255, 214, 160],
    sunKeyRgb: [GOLDEN_KEY_RGB[0] * 0.98, GOLDEN_KEY_RGB[1] * 0.98, GOLDEN_KEY_RGB[2] * 0.98],
    ambientShadowRgb: [0.34, 0.45, 0.7],
    horizonGlowStrength: 0.62,
    fogWarmMix: 0.35,
  },
  clear_day: {
    zenithRgb: [82, 132, 198],
    horizonRgb: [207, 228, 247],
    sunHaloRgb: [255, 236, 186],
    cloudRgb: [252, 250, 246],
    sunKeyRgb: [0.88, 0.85, 0.78],
    ambientShadowRgb: [0.46, 0.56, 0.72],
    horizonGlowStrength: 0.14,
    fogWarmMix: 0,
  },
  overcast: {
    zenithRgb: [128, 138, 150],
    horizonRgb: [185, 196, 207],
    sunHaloRgb: [214, 220, 226],
    cloudRgb: [212, 216, 222],
    sunKeyRgb: [0.58, 0.6, 0.64],
    ambientShadowRgb: [0.5, 0.54, 0.6],
    horizonGlowStrength: 0.08,
    fogWarmMix: 0,
  },
  twilight: {
    zenithRgb: [32, 38, 76],
    horizonRgb: [148, 114, 158],
    sunHaloRgb: [240, 148, 118],
    cloudRgb: [168, 142, 174],
    sunKeyRgb: [0.82, 0.52, 0.48],
    ambientShadowRgb: [0.24, 0.31, 0.56],
    horizonGlowStrength: 0.36,
    fogWarmMix: 0.15,
  },
};

const parseHexChannel = (part: string, fallback: number): number => {
  const val = parseInt(part, 16);
  return Number.isNaN(val) ? fallback : val;
};

/** Computes normalized sun direction vector `[x, y, z]` from atmosphere angles. */
export const computeWorldSunDir = (product: WorldProduct): readonly [number, number, number] => {
  const elevDeg = Math.max(1, Math.min(89, product.source.atmosphere.sunElevationDeg));
  const el = (elevDeg * Math.PI) / 180;
  const az = (product.source.atmosphere.sunAzimuthDeg * Math.PI) / 180;
  const cosEl = Math.cos(el);
  return [Math.sin(az) * cosEl, Math.sin(el), Math.cos(az) * cosEl];
};

/** Parses `#RRGGBB` into `[0..255]` RGB channels with cool-sky fallback. */
export const parseHexRgb = (hex: string): readonly [number, number, number] => {
  const clean = hex.startsWith('#') ? hex.slice(1) : hex;
  return [
    parseHexChannel(clean.slice(0, 2), 180),
    parseHexChannel(clean.slice(2, 4), 195),
    parseHexChannel(clean.slice(4, 6), 210),
  ];
};

/** Computes RGB directional key + cool-sky ambient light multipliers. */
export const computeSurfaceLightRgb = (
  preset: WorldAtmospherePreset,
  sunDot: number,
  skylight: number,
): readonly [number, number, number] => {
  const pal = WORLD_LIGHT_PRESETS[preset];
  const skyFill = 0.6 + skylight * 0.42;
  const keyW = Math.pow(clamp01(sunDot), 0.85) * (0.45 + skylight * 0.65);
  return [
    pal.ambientShadowRgb[0] * skyFill + pal.sunKeyRgb[0] * keyW,
    pal.ambientShadowRgb[1] * skyFill + pal.sunKeyRgb[1] * keyW,
    pal.ambientShadowRgb[2] * skyFill + pal.sunKeyRgb[2] * keyW,
  ];
};

/** Shades vertical cliff risers with warm key / cool sky-shadow contrast and strata bands. */
export const shadeRiserRgb = (
  preset: WorldAtmospherePreset,
  baseRgb: readonly [number, number, number],
  sunDot: number,
  skylight: number,
  strata: number,
): readonly [number, number, number] => {
  const pal = WORLD_LIGHT_PRESETS[preset];
  const skyFill = 0.56 + skylight * 0.4;
  const keyW = clamp01(sunDot) * 0.72;
  return [
    baseRgb[0] * strata * (pal.ambientShadowRgb[0] * skyFill + pal.sunKeyRgb[0] * keyW),
    baseRgb[1] * strata * (pal.ambientShadowRgb[1] * skyFill + pal.sunKeyRgb[1] * keyW),
    baseRgb[2] * strata * (pal.ambientShadowRgb[2] * skyFill + pal.sunKeyRgb[2] * keyW),
  ];
};

/** Shades shallow/deep water with preset-aware golden-hour sun shimmer. */
export const shadeWaterRgb = (
  preset: WorldAtmospherePreset,
  waterH: number,
  rawH: number,
  sunDot: number,
): readonly [number, number, number] => {
  const depth = Math.max(0, waterH - rawH);
  const base: readonly [number, number, number] =
    depth <= 1.2 ? [196, 232, 240] : depth <= 4 ? [46, 164, 178] : [20, 62, 122];
  if (preset !== 'golden_hour') return base;
  const shimmer = 0.14 + clamp01(sunDot) * 0.16;
  return [
    base[0] * (1 - shimmer) + 255 * shimmer,
    base[1] * (1 - shimmer) + 184 * shimmer,
    base[2] * (1 - shimmer) + 108 * shimmer,
  ];
};

/** Blends shaded terrain RGB into atmospheric fog with optional golden-hour horizon warmth. */
export const blendFogRgb = (
  preset: WorldAtmospherePreset,
  litRgb: readonly [number, number, number],
  fogRgb: readonly [number, number, number],
  fogT: number,
): readonly [number, number, number] => {
  const pal = WORLD_LIGHT_PRESETS[preset];
  const wm = pal.fogWarmMix;
  const fr = fogRgb[0] * (1 - wm) + pal.horizonRgb[0] * wm;
  const fg = fogRgb[1] * (1 - wm) + pal.horizonRgb[1] * wm;
  const fb = fogRgb[2] * (1 - wm) + pal.horizonRgb[2] * wm;
  const inv = 1 - fogT;
  return [litRgb[0] * inv + fr * fogT, litRgb[1] * inv + fg * fogT, litRgb[2] * inv + fb * fogT];
};

const skyCloudFactor = (
  px: number,
  py: number,
  width: number,
  height: number,
  cov: number,
): number => {
  if (py >= height * 0.36) return 0;
  const z = 1 / Math.max(0.08, 0.38 - py / height);
  const u = ((px - width * 0.5) / height) * z * 1.4;
  const n =
    0.5 * Math.sin(u * 1.7 + z * 0.65) +
    0.3 * Math.cos(u * 3.1 - z * 1.1) +
    0.2 * Math.sin((u + z) * 5.2);
  const fade = clamp01(1 - py / (height * 0.36));
  return clamp01((n + cov * 1.4 - 0.52) * 1.8) * fade * 0.52;
};

const computeSunScreenPos = (
  fwd: readonly [number, number, number],
  right: readonly [number, number, number],
  sunDir: readonly [number, number, number],
): readonly [number, number, number] => {
  const dotFwd = sunDir[0] * fwd[0] + sunDir[1] * fwd[1] + sunDir[2] * fwd[2];
  const dotRight = sunDir[0] * right[0] + sunDir[2] * right[2];
  const denom = Math.max(0.28, dotFwd);
  const uSun = dotRight / denom;
  const vSun = (sunDir[1] - fwd[1] * dotFwd) / denom;
  return [uSun, vSun, clamp01(dotFwd + 0.35)];
};

/** Fills the sky gradient, warm-dusk horizon glow, solar Mie halo, and procedural clouds. */
export const fillSkyBackdrop = (
  product: WorldProduct,
  fwd: readonly [number, number, number],
  right: readonly [number, number, number],
  sunDir: readonly [number, number, number],
  fogRgb: readonly [number, number, number],
  rgba: Uint8Array,
  width: number,
  height: number,
): void => {
  const atmo = product.source.atmosphere;
  const pal = WORLD_LIGHT_PRESETS[atmo.preset];
  const [sunU, sunV, sunFront] = computeSunScreenPos(fwd, right, sunDir);
  const clouds = atmo.clouds;
  const aspect = width / Math.max(1, height);
  for (let py = 0; py < height; py += 1) {
    const t = clamp01(py / (height * 0.68));
    const glow = Math.pow(t, 2.1) * pal.horizonGlowStrength;
    const hr = fogRgb[0] * (1 - glow) + pal.horizonRgb[0] * glow;
    const hg = fogRgb[1] * (1 - glow) + pal.horizonRgb[1] * glow;
    const hb = fogRgb[2] * (1 - glow) + pal.horizonRgb[2] * glow;
    const v = (0.5 - py / height) * 0.85;
    for (let px = 0; px < width; px += 1) {
      const u = ((px / Math.max(1, width - 1)) * 2 - 1) * 0.85 * aspect;
      const d = clamp01(Math.hypot((u - sunU) * 0.55, v - sunV * 0.55));
      const halo = Math.pow(1 - d, 4.2) * (0.35 + 0.45 * sunFront);
      let r = pal.zenithRgb[0] * (1 - t) + hr * t + halo * pal.sunHaloRgb[0];
      let g = pal.zenithRgb[1] * (1 - t) + hg * t + halo * pal.sunHaloRgb[1];
      let b = pal.zenithRgb[2] * (1 - t) + hb * t + halo * pal.sunHaloRgb[2];
      if (clouds) {
        const cw = skyCloudFactor(px, py, width, height, clouds.coverage);
        r = r * (1 - cw) + pal.cloudRgb[0] * cw;
        g = g * (1 - cw) + pal.cloudRgb[1] * cw;
        b = b * (1 - cw) + pal.cloudRgb[2] * cw;
      }
      const off = (py * width + px) * 4;
      rgba[off] = Math.max(0, Math.min(255, Math.round(r)));
      rgba[off + 1] = Math.max(0, Math.min(255, Math.round(g)));
      rgba[off + 2] = Math.max(0, Math.min(255, Math.round(b)));
      rgba[off + 3] = 255;
    }
  }
};
