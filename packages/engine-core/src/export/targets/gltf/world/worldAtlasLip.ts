import { clamp01 } from '@ashfox/internal-contracts';
import type { TileSurface } from './worldAtlasPbr';

const TWO_PI = Math.PI * 2;

const lipCurve01 = (x: number, size: number, seedPhase: number): number => {
  const u = (x / size) * TWO_PI;
  const w1 = Math.sin(u * 2 + seedPhase) * 0.45;
  const w2 = Math.cos(u * 5 - seedPhase * 1.7) * 0.32;
  const w3 = Math.sin(u * 11 + seedPhase * 0.6) * 0.23;
  return clamp01(0.5 + 0.5 * (w1 + w2 + w3));
};

/** Synthesizes `moss_lip` (`25-55%` irregular overhanging moss cap with undercut cavity AO). */
export const buildMossLipSurface = (
  moss: TileSurface,
  under: TileSurface,
  metallic: number,
): TileSurface & { readonly metallic: number } => {
  const n = moss.size;
  const rgba = new Uint8Array(under.rgba);
  const height = Float32Array.from(under.height);
  const ao = Float32Array.from(under.ao);
  const roughness = Float32Array.from(under.roughness);
  const regions = [...under.regions];
  for (let x = 0; x < n; x += 1) {
    const depthY = Math.round(n * (0.26 + 0.27 * lipCurve01(x, n, 1.37)));
    const underEnd = Math.min(n, depthY + Math.max(5, Math.round(n * 0.06)));
    for (let y = 0; y < underEnd; y += 1) {
      const idx = y * n + x;
      if (y < depthY) {
        const edgeDist = (depthY - y) / Math.max(1, n * 0.04);
        const hLift = clamp01(edgeDist) * 0.2;
        rgba.set(moss.rgba.subarray(idx * 4, idx * 4 + 4), idx * 4);
        height[idx] = clamp01(Math.max(0.68, moss.height[idx]!) + hLift);
        ao[idx] = clamp01(moss.ao[idx]! * (y >= depthY - 2 ? 0.88 : 1));
        roughness[idx] = moss.roughness[idx]!;
        regions[idx] = moss.regions[idx]!;
      } else {
        const dist = (y - depthY) / Math.max(1, underEnd - depthY);
        const smooth = dist * dist * (3 - 2 * dist);
        const shade = 0.8 + 0.2 * smooth;
        rgba[idx * 4] = Math.round(rgba[idx * 4]! * shade);
        rgba[idx * 4 + 1] = Math.round(rgba[idx * 4 + 1]! * shade);
        rgba[idx * 4 + 2] = Math.round(rgba[idx * 4 + 2]! * shade);
        ao[idx] = clamp01(ao[idx]! * (0.64 + 0.36 * smooth));
        height[idx] = clamp01(height[idx]! * (0.72 + 0.28 * smooth));
      }
    }
  }
  return {
    size: n,
    rgba,
    height,
    ao,
    roughness,
    regions,
    authored: { height: true, roughness: true },
    metallic,
  };
};

const findLipBottomRow = (
  rgba: Uint8Array,
  n: number,
  x: number,
  kind: 'grass_lip' | 'snow_lip',
): number => {
  let lipBottom = -1;
  const minRow = Math.floor(n * 0.22);
  const maxRow = Math.floor(n * 0.72);
  for (let y = minRow; y <= maxRow; y += 1) {
    const o = (y * n + x) * 4;
    const [r, g, b] = [rgba[o]!, rgba[o + 1]!, rgba[o + 2]!];
    const isCap = kind === 'snow_lip' ? r > 180 && g > 185 && b > 195 : g > r + 6;
    if (isCap) lipBottom = y;
  }
  return lipBottom;
};

const shadeUndercutBand = (
  rgba: Uint8Array,
  height: Float32Array,
  ao: Float32Array,
  n: number,
  x: number,
  lipBottom: number,
  bandPx: number,
): void => {
  for (let dy = 1; dy <= bandPx; dy += 1) {
    const y = lipBottom + dy;
    if (y >= n) break;
    const idx = y * n + x;
    const t = dy / bandPx;
    const darken = 0.68 + 0.32 * t;
    rgba[idx * 4] = Math.round(rgba[idx * 4]! * darken);
    rgba[idx * 4 + 1] = Math.round(rgba[idx * 4 + 1]! * darken);
    rgba[idx * 4 + 2] = Math.round(rgba[idx * 4 + 2]! * darken);
    ao[idx] = clamp01(ao[idx]! * (0.58 + 0.42 * t));
    height[idx] = clamp01(height[idx]! - 0.1 * (1 - t));
  }
};

/** Enhances `grass_lip` and `snow_lip` with recessed undercut cavity shadowing beneath the overhang. */
export const enhanceLipUndercut = (
  surface: TileSurface & { readonly metallic: number },
  kind: 'grass_lip' | 'snow_lip',
): TileSurface & { readonly metallic: number } => {
  const n = surface.size;
  const rgba = Uint8Array.from(surface.rgba);
  const height = Float32Array.from(surface.height);
  const ao = Float32Array.from(surface.ao);
  const bandPx = Math.max(3, Math.round(n * 0.05));
  for (let x = 0; x < n; x += 1) {
    const lipBottom = findLipBottomRow(rgba, n, x, kind);
    if (lipBottom >= 0) shadeUndercutBand(rgba, height, ao, n, x, lipBottom, bandPx);
  }
  return { ...surface, rgba, height, ao };
};

/** Adds periodic vertical mineral weathering streaks continuous across multi-tile rock families. */
export const applyCliffWeatheringStreaks = (
  surface: TileSurface & { readonly metallic: number },
  familyIndex = 0,
  familyCount = 1,
): TileSurface & { readonly metallic: number } => {
  const n = surface.size;
  const rgba = Uint8Array.from(surface.rgba);
  const ao = Float32Array.from(surface.ao);
  const roughness = Float32Array.from(surface.roughness);
  const totalWidth = Math.max(1, familyCount) * n;
  for (let y = 0; y < n; y += 1) {
    const vFade = 0.8 + 0.2 * Math.cos((y / n) * TWO_PI);
    for (let x = 0; x < n; x += 1) {
      const u = ((x + familyIndex * n) / totalWidth) * TWO_PI;
      const colWave =
        0.5 * Math.sin(u * 3 + 0.4) + 0.35 * Math.cos(u * 7 - 1.1) + 0.15 * Math.sin(u * 13);
      const streak = clamp01(0.5 + 0.5 * colWave) * vFade;
      const shade = 0.94 + 0.1 * (1 - streak);
      const idx = y * n + x;
      rgba[idx * 4] = Math.max(0, Math.min(255, Math.round(rgba[idx * 4]! * shade)));
      rgba[idx * 4 + 1] = Math.max(0, Math.min(255, Math.round(rgba[idx * 4 + 1]! * shade)));
      rgba[idx * 4 + 2] = Math.max(
        0,
        Math.min(255, Math.round(rgba[idx * 4 + 2]! * (shade * 0.99))),
      );
      ao[idx] = clamp01(ao[idx]! * (0.88 + 0.12 * (1 - streak)));
      roughness[idx] = clamp01(roughness[idx]! + (streak - 0.5) * 0.08);
    }
  }
  return { ...surface, rgba, ao, roughness };
};
