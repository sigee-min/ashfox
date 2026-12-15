import { columnGridIndex } from '../../../../compiler/world/columnTop';
import { parseHexRgbBytes } from '../../../../textures/color';
import { sourceTable } from './surfaceRegistry';
import type { WorldProduct } from '../../../../compiler/world/contract';
import { fbm2d } from '../../../../compiler/world/noise';

type HorizonRgb = readonly [number, number, number];

interface HorizonToneMesh {
  readonly positions: number[];
  readonly normals: number[];
  readonly entries: number[];
  readonly indices: number[];
}

interface HorizonPaletteAppender {
  addColor(rgb: HorizonRgb): number;
}

const CLIFF_STRATA_RGB: readonly HorizonRgb[] = [
  [54, 60, 70], // deep slate
  [76, 82, 92], // cool alpine granite
  [64, 74, 86], // weathered blue-grey gneiss
  [88, 79, 71], // warm ironstone stratum
  [46, 51, 60], // shadow shale crevice
  [174, 186, 198], // high frost-dusted ledge
];

const PINE_BELT_RGB: readonly HorizonRgb[] = [
  [40, 62, 46], // deep alpine pine
  [50, 74, 52], // spruce canopy
  [33, 51, 41], // conifer shadow
  [64, 84, 56], // timberline moss-pine
];

const FOOTHILL_RGB: readonly HorizonRgb[] = [
  [96, 116, 66], // warm sunlit meadow
  [74, 94, 60], // cool sage meadow
  [114, 100, 82], // warm scree
  [94, 92, 86], // weathered talus
];

const SNOW_RIDGE_RGB: readonly HorizonRgb[] = [
  [228, 235, 242], // crisp snowcap
  [188, 202, 218], // ice-blue snow shadow
  [124, 134, 146], // windswept frost rock
];

interface AlpineToneIndices {
  readonly cliff: readonly number[];
  readonly pine: readonly number[];
  readonly foothill: readonly number[];
  readonly snow: readonly number[];
}

const registerAlpinePalette = (palette: HorizonPaletteAppender): AlpineToneIndices => ({
  cliff: CLIFF_STRATA_RGB.map((rgb) => palette.addColor(rgb)),
  pine: PINE_BELT_RGB.map((rgb) => palette.addColor(rgb)),
  foothill: FOOTHILL_RGB.map((rgb) => palette.addColor(rgb)),
  snow: SNOW_RIDGE_RGB.map((rgb) => palette.addColor(rgb)),
});

const pickCliffStratum = (
  alt: number,
  snowLine: number,
  nx: number,
  nz: number,
  macro: number,
  detail: number,
  tones: AlpineToneIndices,
): number => {
  if (alt >= snowLine - 6 && detail > 0.16) return tones.cliff[5]!;
  if (alt < 48 && macro < -0.18) return detail > 0 ? tones.pine[2]! : tones.foothill[2]!;
  const strataPos = alt + macro * 18 + detail * 6;
  const band = ((Math.floor(strataPos / 9) % 5) + 5) % 5;
  const sunAspect = nx * 0.45 + nz * 0.35;
  if (sunAspect > 0.25 && band === 1) return tones.cliff[3]!;
  if (sunAspect < -0.25 && band === 3) return tones.cliff[4]!;
  return tones.cliff[band]!;
};

const pickSlopeTopTone = (
  alt: number,
  snowLine: number,
  macro: number,
  detail: number,
  tones: AlpineToneIndices,
): number => {
  if (alt >= snowLine + 4) return detail < -0.15 ? tones.snow[1]! : tones.snow[0]!;
  if (alt >= snowLine - 10) {
    if (macro + detail * 0.5 > 0.08) return tones.snow[1]!;
    return detail > 0 ? tones.snow[2]! : tones.cliff[1]!;
  }
  if (alt >= 30) {
    const idx = Math.max(0, Math.min(3, Math.floor((macro * 0.7 + detail * 0.3 + 0.65) * 3.1)));
    return tones.pine[idx]!;
  }
  const idx = Math.max(0, Math.min(3, Math.floor((macro * 0.6 + detail * 0.4 + 0.65) * 3.1)));
  return tones.foothill[idx]!;
};

const pickMountainEntry = (
  wx: number,
  wy: number,
  wz: number,
  nx: number,
  ny: number,
  nz: number,
  seaLevel: number,
  seed: number,
  tones: AlpineToneIndices,
): number => {
  const alt = wy - seaLevel;
  const macro = fbm2d(wx * 0.009, wz * 0.009, seed + 5101, 2);
  const detail = fbm2d(wx * 0.026, wz * 0.026, seed + 5309, 2);
  const snowLine = 74 + macro * 16;
  if (Math.abs(ny) < 0.55) {
    return pickCliffStratum(alt, snowLine, nx, nz, macro, detail, tones);
  }
  return pickSlopeTopTone(alt, snowLine, macro, detail, tones);
};

const STRATA_BAND_M = 18;
const MAX_CLIFF_SUBDIVS = 5;

const isIsolatedQuad = (indices: readonly number[], t: number): boolean => {
  if (t + 5 >= indices.length) return false;
  const a0 = indices[t]!;
  return (
    indices[t + 1] === a0 + 1 &&
    indices[t + 2] === a0 + 2 &&
    indices[t + 3] === a0 &&
    indices[t + 4] === a0 + 2 &&
    indices[t + 5] === a0 + 3
  );
};

const subdivideTallCliffQuad = (
  mesh: HorizonToneMesh,
  t: number,
  sea: number,
  seed: number,
  tones: AlpineToneIndices,
): boolean => {
  const { positions, normals, entries, indices } = mesh;
  if (!isIsolatedQuad(indices, t)) return false;
  const a0 = indices[t]!;
  const a1 = a0 + 1;
  const a2 = a0 + 2;
  const a3 = a0 + 3;
  const y0 = positions[a0 * 3 + 1]!;
  const y1 = positions[a1 * 3 + 1]!;
  const y2 = positions[a2 * 3 + 1]!;
  const y3 = positions[a3 * 3 + 1]!;
  if (Math.abs(y0 - y1) > 0.01 || Math.abs(y2 - y3) > 0.01) return false;
  const height = y2 - y0;
  if (height <= STRATA_BAND_M * 1.25) return false;

  const bands = Math.min(MAX_CLIFF_SUBDIVS, Math.max(2, Math.round(height / STRATA_BAND_M)));
  const x0 = positions[a0 * 3]!;
  const z0 = positions[a0 * 3 + 2]!;
  const x1 = positions[a1 * 3]!;
  const z1 = positions[a1 * 3 + 2]!;
  const nx = normals[a0 * 3]!;
  const ny = normals[a0 * 3 + 1]!;
  const nz = normals[a0 * 3 + 2]!;
  const mx = (x0 + x1) * 0.5;
  const mz = (z0 + z1) * 0.5;

  const stepH = height / bands;
  const yTop0 = y0 + stepH;
  positions[a2 * 3 + 1] = yTop0;
  positions[a3 * 3 + 1] = yTop0;
  const tone0 = pickMountainEntry(mx, y0 + stepH * 0.5, mz, nx, ny, nz, sea, seed, tones);
  entries[a0] = tone0;
  entries[a1] = tone0;
  entries[a2] = tone0;
  entries[a3] = tone0;

  for (let b = 1; b < bands; b += 1) {
    const yb = y0 + b * stepH;
    const yt = b === bands - 1 ? y2 : y0 + (b + 1) * stepH;
    const tone = pickMountainEntry(mx, (yb + yt) * 0.5, mz, nx, ny, nz, sea, seed, tones);
    const base = positions.length / 3;
    positions.push(x0, yb, z0, x1, yb, z1, x1, yt, z1, x0, yt, z0);
    for (let v = 0; v < 4; v += 1) {
      normals.push(nx, ny, nz);
      entries.push(tone);
    }
    indices.push(base, base + 1, base + 2, base, base + 2, base + 3);
  }
  return true;
};

const faceCentroid = (
  positions: readonly number[],
  i0: number,
  i1: number,
  i2: number,
  i3: number,
  quad: boolean,
): readonly [number, number, number] => {
  const s = quad ? 0.25 : 1 / 3;
  return [
    (positions[i0 * 3]! +
      positions[i1 * 3]! +
      positions[i2 * 3]! +
      (quad ? positions[i3 * 3]! : 0)) *
      s,
    (positions[i0 * 3 + 1]! +
      positions[i1 * 3 + 1]! +
      positions[i2 * 3 + 1]! +
      (quad ? positions[i3 * 3 + 1]! : 0)) *
      s,
    (positions[i0 * 3 + 2]! +
      positions[i1 * 3 + 2]! +
      positions[i2 * 3 + 2]! +
      (quad ? positions[i3 * 3 + 2]! : 0)) *
      s,
  ];
};

const shadeHorizonFace = (
  natural: ReadonlySet<number>,
  hf: WorldProduct['heightfield'],
  horizon: readonly (number | undefined)[],
  mesh: HorizonToneMesh,
  t: number,
  quad: boolean,
  half: number,
  seaLevel: number,
  seed: number,
  tones: AlpineToneIndices,
): void => {
  const { positions, normals, entries, indices } = mesh;
  const i0 = indices[t]!;
  if (!natural.has(entries[i0]!)) return;
  const i1 = indices[t + 1]!;
  const i2 = indices[t + 2]!;
  const i3 = quad ? i0 + 3 : i2;
  const [cx, cy, cz] = faceCentroid(positions, i0, i1, i2, i3, quad);
  const isOuter = Math.abs(cx) >= half - 0.5 || Math.abs(cz) >= half - 0.5;
  if ((!isOuter && cy - seaLevel < 32) || cy - seaLevel <= 2.5) return;
  const nx = normals[i0 * 3]!;
  const ny = normals[i0 * 3 + 1]!;
  const nz = normals[i0 * 3 + 2]!;
  const tint = horizon[hf.biomes[columnGridIndex(hf, cx, cz)]!];
  if (tint === undefined && quad && isOuter && Math.abs(ny) < 0.55) {
    if (subdivideTallCliffQuad(mesh, t, seaLevel, seed, tones)) return;
  }
  const tone = tint ?? pickMountainEntry(cx, cy, cz, nx, ny, nz, seaLevel, seed, tones);
  entries[i0] = tone;
  entries[i1] = tone;
  entries[i2] = tone;
  if (quad) entries[i3] = tone;
};

/**
 * Enriches distant outer-horizon and elevated alpine horizon faces with geological cliff strata,
 * alpine pine timberline belts, warm sunlit foothills, and crisp snow-peak tonal variation.
 * Preserves inner low-elevation settlement/terrain slots untouched, assigning one uniform palette
 * index per quad so palette UVs never interpolate across unrelated texels.
 */
export const applyHorizonMountainTones = (
  product: WorldProduct,
  mesh: HorizonToneMesh,
  palette: HorizonPaletteAppender,
): void => {
  const { size, seaLevel } = product.heightfield;
  const half = size * 0.5;
  const seed = product.source.terrain.seed;
  const natural = sourceTable(product).horizon;
  const tones = registerAlpinePalette(palette);
  const hf = product.heightfield;
  const horizon = hf.biomeProfiles.map((b) =>
    b.climate ? palette.addColor(parseHexRgbBytes(b.horizon)!) : undefined,
  );
  const origIndexCount = mesh.indices.length;

  for (let t = 0; t + 2 < origIndexCount; t += 3) {
    const quad = isIsolatedQuad(mesh.indices, t);
    shadeHorizonFace(natural, hf, horizon, mesh, t, quad, half, seaLevel, seed, tones);
    if (quad) t += 3;
  }
};
