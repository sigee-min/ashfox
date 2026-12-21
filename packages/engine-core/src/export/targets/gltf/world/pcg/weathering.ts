import { smoothstep } from '@ashfox/internal-contracts';

export type PcgVec3 = readonly [number, number, number];

export const PCG_HLOD_LEVELS = [64, 256, 1024, 4096] as const;
export type PcgTileLevel = (typeof PCG_HLOD_LEVELS)[number];

/** Each HLOD ancestor spans two quadtree levels (4x4 = 16 children). */
export const PCG_LEVEL_RATIO = 4;
export const PCG_MAX_MATERIAL_WEIGHTS = 4;

/** Bounded point/cell sample from the shared PCG terrain, water and climate fields. */
export interface PcgFieldSample {
  readonly height: number;
  readonly minHeight?: number;
  readonly waterLevel: number;
  /** Surface slope in [0, 1] (0 = flat, 1 = vertical). */
  readonly slope: number;
  /** Signed curvature in [-1, 1] (negative = concave hollow, positive = convex ridge). */
  readonly curvature: number;
  readonly moisture: number;
  readonly flow: number;
  readonly exposure: number;
  readonly sediment: number;
  readonly materialId: number;
  /** Linear RGB base albedo in [0, 1]. */
  readonly albedo: PcgVec3;
  readonly roughness: number;
  readonly hasOpening?: boolean;
  readonly isRoad?: boolean;
}

export type PcgFieldSampler = (wx: number, wz: number, spanM: number) => PcgFieldSample;

export interface PcgMaterialWeight {
  readonly materialId: number;
  readonly weight: number;
}

export interface PcgWeathering {
  readonly moss: number;
  readonly wet: number;
  readonly snow: number;
  readonly sediment: number;
  readonly wear: number;
  readonly rust: number;
  readonly macroTint: PcgVec3;
  readonly roughnessDelta: number;
}

export interface PcgMacroColor {
  readonly albedo: PcgVec3;
  readonly roughness: number;
  readonly wetMask: number;
  readonly ridgeMask: number;
  readonly weathering: PcgWeathering;
}

export const clamp01 = (v: number): number => (v < 0 ? 0 : v > 1 ? 1 : v);

const clamp = (v: number, lo: number, hi: number): number => (v < lo ? lo : v > hi ? hi : v);

const mix = (a: number, b: number, t: number): number => a + (b - a) * t;

const mix3 = (a: PcgVec3, b: PcgVec3, t: number): PcgVec3 => [
  mix(a[0], b[0], t),
  mix(a[1], b[1], t),
  mix(a[2], b[2], t),
];

const assertFinite = (v: number, label: string): number => {
  if (!Number.isFinite(v)) throw new Error(`PCG sample ${label} must be finite, got ${v}`);
  return v;
};

/** Validates and clamps one field sample so downstream reduction stays bounded and fail-closed. */
export const sanitizeFieldSample = (raw: PcgFieldSample): PcgFieldSample => {
  const height = assertFinite(raw.height, 'height');
  const waterLevel = assertFinite(raw.waterLevel, 'waterLevel');
  const minHeight =
    raw.minHeight === undefined ? height : Math.min(height, assertFinite(raw.minHeight, 'minY'));
  const materialId = clamp(Math.trunc(assertFinite(raw.materialId, 'materialId')), 0, 0xffff);
  return {
    height,
    minHeight,
    waterLevel,
    slope: clamp01(assertFinite(raw.slope, 'slope')),
    curvature: clamp(assertFinite(raw.curvature, 'curvature'), -1, 1),
    moisture: clamp01(assertFinite(raw.moisture, 'moisture')),
    flow: clamp01(assertFinite(raw.flow, 'flow')),
    exposure: clamp01(assertFinite(raw.exposure, 'exposure')),
    sediment: clamp01(assertFinite(raw.sediment, 'sediment')),
    materialId,
    albedo: [
      clamp01(assertFinite(raw.albedo[0], 'albedo.r')),
      clamp01(assertFinite(raw.albedo[1], 'albedo.g')),
      clamp01(assertFinite(raw.albedo[2], 'albedo.b')),
    ],
    roughness: clamp01(assertFinite(raw.roughness, 'roughness')),
    ...(raw.hasOpening ? { hasOpening: true } : {}),
    ...(raw.isRoad ? { isRoad: true } : {}),
  };
};

export const sampleBoundedField = (
  sampler: PcgFieldSampler,
  wx: number,
  wz: number,
  spanM: number,
): PcgFieldSample => {
  if (!Number.isFinite(wx) || !Number.isFinite(wz) || !(spanM > 0) || !Number.isFinite(spanM)) {
    throw new Error(`Invalid PCG sample request (${wx}, ${wz}, span=${spanM})`);
  }
  return sanitizeFieldSample(sampler(wx, wz, spanM));
};

const MOSS_TINT: PcgVec3 = [0.22, 0.34, 0.14];
const SEDIMENT_TINT: PcgVec3 = [0.56, 0.49, 0.39];
const SNOW_TINT: PcgVec3 = [0.84, 0.87, 0.91];
const RUST_TINT: PcgVec3 = [0.46, 0.28, 0.18];
const WET_TINT: PcgVec3 = [0.52, 0.54, 0.56];
const WEAR_TINT: PcgVec3 = [0.76, 0.75, 0.73];

/**
 * Pure weathering factors computed strictly from shared world fields so adjacent tiles and HLOD
 * levels agree continuously at borders and in motion.
 */
export const evaluateWeathering = (
  sample: PcgFieldSample,
  seaLevel: number,
  snowLineM = seaLevel + 96,
): PcgWeathering => {
  const depth = sample.waterLevel - sample.height;
  const wetFromWater = smoothstep(-1.5, 0.25, depth);
  const wetFromSea = smoothstep(-2.0, 0.2, seaLevel - sample.height);
  const wet = clamp01(Math.max(wetFromWater, wetFromSea, sample.flow * 0.55));
  const flat = 1 - smoothstep(0.28, 0.82, sample.slope);
  const hollow = smoothstep(-0.6, 0.05, -sample.curvature);
  const crest = smoothstep(0.05, 0.65, sample.curvature);
  const moss = clamp01(sample.moisture * flat * (1 - wet * 0.65) * (1 - sample.flow * 0.4));
  const snowAlt = smoothstep(snowLineM - 10, snowLineM + 18, sample.height);
  const snow = clamp01(snowAlt * flat * (0.65 + 0.35 * sample.exposure) * (1 - wet * 0.9));
  const sediment = clamp01(sample.sediment * 0.65 + hollow * (0.25 + 0.35 * sample.flow));
  const wear = clamp01(crest * 0.5 + sample.slope * 0.35 + sample.exposure * 0.25);
  const rust = clamp01(wet * wear * sample.exposure * (1 - snow));
  const base = mix3([1, 1, 1], WEAR_TINT, wear * 0.35);
  const tinted = mix3(
    mix3(
      mix3(mix3(base, SEDIMENT_TINT, sediment * 0.45), MOSS_TINT, moss * 0.5),
      RUST_TINT,
      rust * 0.3,
    ),
    SNOW_TINT,
    snow * 0.78,
  );
  const macroTint = mix3(tinted, WET_TINT, wet * 0.52);
  const roughnessDelta = clamp(
    -wet * 0.38 + moss * 0.14 + sediment * 0.12 + snow * 0.08 - wear * 0.06,
    -0.5,
    0.5,
  );
  return { moss, wet, snow, sediment, wear, rust, macroTint, roughnessDelta };
};

/** Derives continuous macro albedo, roughness, shoreline wetness and ridge mask from shared fields. */
export const evaluateMacroColor = (
  sample: PcgFieldSample,
  seaLevel: number,
  snowLineM = seaLevel + 96,
): PcgMacroColor => {
  const weathering = evaluateWeathering(sample, seaLevel, snowLineM);
  const albedo: PcgVec3 = [
    clamp01(sample.albedo[0] * weathering.macroTint[0]),
    clamp01(sample.albedo[1] * weathering.macroTint[1]),
    clamp01(sample.albedo[2] * weathering.macroTint[2]),
  ];
  const roughness = clamp(sample.roughness + weathering.roughnessDelta, 0.04, 1);
  const ridgeMask = clamp01(
    smoothstep(0.08, 0.6, sample.curvature) * 0.7 +
      smoothstep(0.25, 0.85, sample.slope) * 0.3 * sample.exposure,
  );
  return { albedo, roughness, wetMask: weathering.wet, ridgeMask, weathering };
};

/** Order-independent top-K normalized material weight reduction. */
export const aggregateMaterialWeights = (
  materialIds: ArrayLike<number>,
  weights?: ArrayLike<number>,
): readonly PcgMaterialWeight[] => {
  const n = materialIds.length;
  if (n === 0) return [];
  const totals = new Map<number, number>();
  for (let i = 0; i < n; i += 1) {
    const id = clamp(Math.trunc(materialIds[i] ?? 0), 0, 0xffff);
    const w = weights ? Math.max(0, weights[i] ?? 0) : 1;
    if (w <= 0) continue;
    totals.set(id, (totals.get(id) ?? 0) + w);
  }
  const sorted = [...totals.entries()]
    .sort((a, b) => b[1] - a[1] || a[0] - b[0])
    .slice(0, PCG_MAX_MATERIAL_WEIGHTS);
  const sum = sorted.reduce((acc, [, w]) => acc + w, 0);
  if (sum <= 0) return [{ materialId: sorted[0]?.[0] ?? 0, weight: 1 }];
  return sorted.map(([materialId, w]) => ({ materialId, weight: w / sum }));
};

/** Deterministically merges child material weight tables into one top-K normalized table. */
export const mergeMaterialWeights = (
  tables: readonly (readonly PcgMaterialWeight[])[],
  tableWeights?: readonly number[],
): readonly PcgMaterialWeight[] => {
  const totals = new Map<number, number>();
  for (let i = 0; i < tables.length; i += 1) {
    const scale = tableWeights ? Math.max(0, tableWeights[i] ?? 0) : 1;
    if (scale <= 0) continue;
    for (const entry of tables[i]!) {
      if (entry.weight <= 0) continue;
      totals.set(entry.materialId, (totals.get(entry.materialId) ?? 0) + entry.weight * scale);
    }
  }
  const sorted = [...totals.entries()]
    .sort((a, b) => b[1] - a[1] || a[0] - b[0])
    .slice(0, PCG_MAX_MATERIAL_WEIGHTS);
  const sum = sorted.reduce((acc, [, w]) => acc + w, 0);
  if (sum <= 0) return [];
  return sorted.map(([materialId, w]) => ({ materialId, weight: w / sum }));
};
