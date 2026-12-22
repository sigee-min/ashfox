import { smoothstep } from '@ashfox/internal-contracts';
import {
  ART_DIRECTION_CONTACT,
  ART_DIRECTION_MOISTURE,
  evaluateSurfaceResponse,
  type ArtDirectionMaterialSpec,
  type ArtDirectionSurfaceState,
} from '../../../../../../../library/sdk/spec/artDirection';

export type PcgVec3 = readonly [number, number, number];

export const PCG_HLOD_LEVELS = [64, 256, 1024, 4096] as const;
export type PcgTileLevel = (typeof PCG_HLOD_LEVELS)[number];

/** Each HLOD ancestor spans two quadtree levels (4x4 = 16 children). */
export const PCG_LEVEL_RATIO = 4;
const PCG_MAX_MATERIAL_WEIGHTS = 4;
export const PCG_CONTACT_RANGE_M = ART_DIRECTION_CONTACT.referenceScaleM;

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
  /** Optional local support geometry top elevation in metres (foundation, stair tread, floor). */
  readonly supportHeight?: number;
  /** Optional explicit distance to local support geometry in metres. */
  readonly contactDistanceM?: number;
  /** Optional horizontal distance in metres to the nearest valid local water surface. */
  readonly waterDistanceM?: number;
  /** Explicit local water presence; false disables water contact and immersion completely. */
  readonly hasWater?: boolean;
  /** Overhead shelter in [0, 1] (0 = open sky, 1 = fully covered eave or roof). */
  readonly overheadShelter?: number;
  /** Direct precipitation intensity in [0, 1]. */
  readonly rain?: number;
  /** Focused eave runoff drip-edge intensity in [0, 1]. */
  readonly dripEdge?: number;
  /** Surface drainage rate in [0, 1] (0 = undrained, 1 = free-draining). */
  readonly drainage?: number;
  /** Optional world-space surface normal used to distinguish tops, walls and undersides. */
  readonly normal?: PcgVec3;
  /** Optional normal Y component in [-1, 1] when full normal is unavailable. */
  readonly upFacing?: number;
  /** Material moisture receptivity (porosity/wettability) in [0, 1]; 0 = non-wettable. */
  readonly receptivity?: number;
  /** Material pooling/runoff affinity in [0, 1]; 0 = zero affinity. */
  readonly affinity?: number;
  /** Linear metallic factor in [0, 1]. */
  readonly metallic?: number;
  /** Base clearcoat factor in [0, 1]. */
  readonly coat?: number;
  /** Canonical surface state from the shared art-direction contract. */
  readonly surfaceState?: ArtDirectionSurfaceState;
}

export type PcgFieldSampler = (wx: number, wz: number, spanM: number) => PcgFieldSample;

export interface PcgMaterialWeight {
  readonly materialId: number;
  readonly weight: number;
}

interface PcgWaterState {
  readonly hasSurface: boolean;
  readonly waterLevel: number;
  readonly underwater: boolean;
  readonly underwaterDepthM: number;
  readonly distanceM: number;
  readonly contact: number;
}

interface PcgWeathering {
  readonly contactDistanceM: number;
  readonly groundContact: number;
  readonly waterContact: number;
  readonly wet: number;
  readonly rain: number;
  readonly drip: number;
  readonly shelter: number;
  readonly drainage: number;
  readonly wear: number;
  readonly puddle: number;
  readonly coat: number;
  readonly underwater: boolean;
  readonly underwaterDepthM: number;
}

interface PcgMacroColor {
  readonly albedo: PcgVec3;
  readonly roughness: number;
  readonly wetMask: number;
  readonly ridgeMask: number;
  readonly weathering: PcgWeathering;
}

const clamp01 = (v: number): number => (v < 0 ? 0 : v > 1 ? 1 : v);

const clamp = (v: number, lo: number, hi: number): number => (v < lo ? lo : v > hi ? hi : v);

const assertFinite = (v: number, label: string): number => {
  if (!Number.isFinite(v)) throw new Error(`PCG sample ${label} must be finite, got ${v}`);
  return v;
};

const optUnit = (v: number | undefined, label: string): number | undefined =>
  v === undefined ? undefined : clamp01(assertFinite(v, label));

const optNonNeg = (v: number | undefined, label: string): number | undefined =>
  v === undefined ? undefined : Math.max(0, assertFinite(v, label));

const sanitizeNormal = (raw: PcgVec3 | undefined): PcgVec3 | undefined => {
  if (raw === undefined) return undefined;
  const x = assertFinite(raw[0], 'normal.x');
  const y = assertFinite(raw[1], 'normal.y');
  const z = assertFinite(raw[2], 'normal.z');
  const len = Math.hypot(x, y, z);
  return len > 1e-8 ? [x / len, y / len, z / len] : [0, 1, 0];
};

/** Validates and clamps one field sample so downstream reduction stays bounded and fail-closed. */
const sanitizeFieldSample = (raw: PcgFieldSample): PcgFieldSample => {
  const height = assertFinite(raw.height, 'height');
  const rawWaterLevel = assertFinite(raw.waterLevel, 'waterLevel');
  const waterLevel = raw.hasWater === false ? height : rawWaterLevel;
  const minHeight =
    raw.minHeight === undefined ? height : Math.min(height, assertFinite(raw.minHeight, 'minY'));
  const materialId = clamp(Math.trunc(assertFinite(raw.materialId, 'materialId')), 0, 0xffff);
  const supportHeight =
    raw.supportHeight === undefined ? undefined : assertFinite(raw.supportHeight, 'supportHeight');
  const contactDistanceM = optNonNeg(raw.contactDistanceM, 'contactDistanceM');
  const waterDistanceM = optNonNeg(raw.waterDistanceM, 'waterDistanceM');
  const overheadShelter = optUnit(raw.overheadShelter, 'overheadShelter');
  const rain = optUnit(raw.rain, 'rain');
  const dripEdge = optUnit(raw.dripEdge, 'dripEdge');
  const drainage = optUnit(raw.drainage, 'drainage');
  const normal = sanitizeNormal(raw.normal);
  const upFacing =
    raw.upFacing === undefined ? undefined : clamp(assertFinite(raw.upFacing, 'upFacing'), -1, 1);
  const receptivity = optUnit(raw.receptivity, 'receptivity');
  const affinity = optUnit(raw.affinity, 'affinity');
  const metallic = optUnit(raw.metallic, 'metallic');
  const coat = optUnit(raw.coat, 'coat');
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
    ...(supportHeight !== undefined ? { supportHeight } : {}),
    ...(contactDistanceM !== undefined ? { contactDistanceM } : {}),
    ...(waterDistanceM !== undefined ? { waterDistanceM } : {}),
    ...(raw.hasWater !== undefined ? { hasWater: raw.hasWater } : {}),
    ...(overheadShelter !== undefined ? { overheadShelter } : {}),
    ...(rain !== undefined ? { rain } : {}),
    ...(dripEdge !== undefined ? { dripEdge } : {}),
    ...(drainage !== undefined ? { drainage } : {}),
    ...(normal !== undefined ? { normal } : {}),
    ...(upFacing !== undefined ? { upFacing } : {}),
    ...(receptivity !== undefined ? { receptivity } : {}),
    ...(affinity !== undefined ? { affinity } : {}),
    ...(metallic !== undefined ? { metallic } : {}),
    ...(coat !== undefined ? { coat } : {}),
    ...(raw.surfaceState !== undefined ? { surfaceState: raw.surfaceState } : {}),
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

/** C1-smooth contact response over [0, 1 m] with zero extra moisture at and beyond 1 m. */
const contactFalloff = (distanceM: number): number => {
  if (!(distanceM < PCG_CONTACT_RANGE_M)) return 0;
  if (distanceM <= 0) return 1;
  return 1 - smoothstep(0, PCG_CONTACT_RANGE_M, distanceM);
};

const resolveUpFacing = (sample: PcgFieldSample): number => {
  if (sample.normal !== undefined) {
    const len = Math.hypot(sample.normal[0], sample.normal[1], sample.normal[2]);
    return len > 1e-8 ? clamp(sample.normal[1] / len, -1, 1) : 1;
  }
  if (sample.upFacing !== undefined) return clamp(sample.upFacing, -1, 1);
  return Math.sqrt(Math.max(0, 1 - sample.slope * sample.slope));
};

const resolveGroundContact = (
  sample: PcgFieldSample,
): { readonly distanceM: number; readonly contact: number } => {
  const supportDistM =
    sample.supportHeight !== undefined && sample.height >= sample.supportHeight
      ? sample.height - sample.supportHeight
      : Infinity;
  const explicitDistM = sample.contactDistanceM ?? Infinity;
  const distanceM = Math.min(supportDistM, explicitDistM);
  return { distanceM, contact: contactFalloff(distanceM) };
};

const dryWaterState = (height: number): PcgWaterState => ({
  hasSurface: false,
  waterLevel: height,
  underwater: false,
  underwaterDepthM: 0,
  distanceM: Infinity,
  contact: 0,
});

/** Canonical bounded physical water decision shared by weathering, meshes, bounds and reduction. */
export const resolveWaterState = (sample: PcgFieldSample): PcgWaterState => {
  if (sample.hasWater === false) return dryWaterState(sample.height);
  if (sample.waterDistanceM !== undefined && sample.waterDistanceM > 0) {
    const dy = Math.max(0, sample.height - sample.waterLevel);
    const distanceM = Math.hypot(sample.waterDistanceM, dy);
    return {
      hasSurface: false,
      waterLevel: sample.height,
      underwater: false,
      underwaterDepthM: 0,
      distanceM,
      contact: contactFalloff(distanceM),
    };
  }
  if (sample.waterLevel > sample.height) {
    return {
      hasSurface: true,
      waterLevel: sample.waterLevel,
      underwater: true,
      underwaterDepthM: sample.waterLevel - sample.height,
      distanceM: 0,
      contact: 1,
    };
  }
  // water.ts writes waterLevel === height as the dry sentinel unless hasWater is explicitly true.
  const hasSurface = sample.hasWater === true || sample.waterLevel < sample.height;
  if (!hasSurface) return dryWaterState(sample.height);
  const distanceM = Math.max(0, sample.height - sample.waterLevel);
  return {
    hasSurface: true,
    waterLevel: sample.waterLevel,
    underwater: false,
    underwaterDepthM: 0,
    distanceM,
    contact: contactFalloff(distanceM),
  };
};

/**
 * Physical weathering factors derived from local support/water geometry and shared
 * art-direction moisture contract so tiles and HLOD levels stay invariant across origin shifts.
 */
const evaluateWeathering = (sample: PcgFieldSample) => {
  const shelter = sample.overheadShelter ?? 0;
  const skyExposure = clamp01(sample.exposure * (1 - shelter));
  const cutoff = ART_DIRECTION_MOISTURE.shelterDryCutoff;
  const shelterFactor = skyExposure <= cutoff ? 0 : (skyExposure - cutoff) / (1 - cutoff);
  const upFacing = resolveUpFacing(sample);
  const upWeight = clamp01(upFacing);
  const drainage = sample.drainage ?? sample.slope;
  const retention = 1 - drainage;
  const receptivity = sample.receptivity ?? 1;
  const affinity = sample.affinity ?? 1;
  const surfaceState = sample.surfaceState ?? 'dry';
  const nonWettable = surfaceState === 'glass' || surfaceState === 'water' || receptivity === 0;

  const ground = resolveGroundContact(sample);
  const water = resolveWaterState(sample);
  const contactDistanceM = Math.min(ground.distanceM, water.distanceM);

  // Undersides (upFacing < 0) reject sky-borne rain and downward drip accumulation.
  const skyIncidence = upFacing < 0 ? 0 : 0.5 * (1 + upFacing);
  const rainDrain = sample.drainage === undefined ? 1 : retention;
  const rain = clamp01((sample.rain ?? 0) * shelterFactor * skyIncidence * rainDrain);
  const drip = clamp01((sample.dripEdge ?? 0) * shelterFactor * skyIncidence);
  const flowWet = upFacing < 0 ? 0 : clamp01(sample.flow * retention * affinity);
  const groundWet = ground.contact * sample.moisture;
  const rawWet = Math.max(groundWet, water.contact, flowWet, rain, drip);
  const localMoisture = nonWettable ? 0 : clamp01(rawWet * receptivity);
  const puddle =
    nonWettable || upFacing <= 0
      ? 0
      : clamp01(Math.max(rain, flowWet) * upWeight * retention * affinity * receptivity);
  const crest = smoothstep(0.05, 0.65, sample.curvature);
  const wear = clamp01(Math.max(crest, sample.slope * sample.exposure));

  const mat: ArtDirectionMaterialSpec = {
    id: `pcg_${sample.materialId}`,
    index: sample.materialId,
    band: null,
    areaClass: 'primary',
    surfaceState,
    albedoLinear: sample.albedo,
    roughness: sample.roughness,
    metallic: sample.metallic ?? 0,
    coat: sample.coat ?? 0,
    alpha: 1,
    emissionLinear: [0, 0, 0],
    ior: 1.5,
    transmission: surfaceState === 'glass' || surfaceState === 'water' ? 1 : 0,
  };
  // Shelter attenuation is already applied once to sky-borne rain/drip; pass skyExposure = 1
  // so capillary ground/water contact stays active under eaves without repeated rain attenuation.
  const response = evaluateSurfaceResponse(ART_DIRECTION_MOISTURE, mat, localMoisture, 1);

  const weathering: PcgWeathering = {
    contactDistanceM,
    groundContact: ground.contact,
    waterContact: water.contact,
    wet: nonWettable ? 0 : response.effectiveWetness,
    rain,
    drip,
    shelter,
    drainage,
    wear,
    puddle,
    coat: response.coat,
    underwater: water.underwater,
    underwaterDepthM: water.underwaterDepthM,
  };
  return { weathering, response };
};

/** Derives continuous macro albedo, roughness, contact wetness and ridge mask from local fields. */
export const evaluateMacroColor = (rawSample: PcgFieldSample): PcgMacroColor => {
  const sample = sanitizeFieldSample(rawSample);
  const { weathering, response } = evaluateWeathering(sample);
  const ridgeMask = clamp01(
    smoothstep(0.08, 0.6, sample.curvature) * 0.7 +
      smoothstep(0.25, 0.85, sample.slope) * 0.3 * sample.exposure,
  );
  return {
    albedo: response.albedoLinear,
    roughness: response.roughness,
    wetMask: weathering.wet,
    ridgeMask,
    weathering,
  };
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
