/**
 * Canonical engine-agnostic world ambience contract and mixer spec (Layer 1 SSOT).
 *
 * Two authorities, never duplicated:
 * - Declarative ambience presets and auto-attach rules are authored once in
 *   `packages/library/std/core/ambience/presets.ashfox`; `AMBIENCE_PRESET_IDS` names the
 *   shipped presets.
 * - Tier-invariant mixer curves, occlusion rules, crossfade and voice priority
 *   functions live only here (`WORLD_AMBIENCE_TUNING` and pure functions below);
 *   every engine SDK implements them identically against `ambience.vectors.json`.
 *
 * Module has zero imports so Node and every SDK generator load it as-is.
 */

/** Shipped `std/core/ambience/presets` preset ids. */
export const AMBIENCE_PRESET_IDS = [
  'river_flow',
  'stream_babble',
  'waterfall_roar',
  'lake_lap',
  'ocean_surf',
  'fountain_splash',
  'hearth_fire',
  'forge',
  'tavern_murmur',
  'chapel_hush',
  'plaza_crowd',
  'street_traffic',
  'cbd_hum',
  'farmyard',
  'forest_birds',
  'meadow_insects',
  'night_wind',
  'wind_open',
  'rain_bed',
  'room_tone_stone_hall',
  'room_tone_timber_room',
  'room_tone_small_chamber',
] as const;
export type AmbiencePresetId = (typeof AMBIENCE_PRESET_IDS)[number];

/** Geometric emitter volume shapes supported by `WorldAmbienceEmitter`. */
export const AMBIENCE_EMITTER_SHAPES = ['point', 'box', 'polyline'] as const;
export type AmbienceEmitterShape = (typeof AMBIENCE_EMITTER_SHAPES)[number];

/** Acoustic space tags shared with compiled structure rooms and `audio-core/src/space.ts`. */
export const AMBIENCE_ACOUSTIC_SPACES = [
  'stone_hall',
  'timber_room',
  'small_chamber',
  'outdoor',
] as const;
export type AmbienceAcousticSpace = (typeof AMBIENCE_ACOUSTIC_SPACES)[number];

/** Indoor acoustic spaces that emit a compiled reverb impulse response asset. */
export const AMBIENCE_REVERB_SPACES = ['stone_hall', 'timber_room', 'small_chamber'] as const;
export type AmbienceReverbSpace = (typeof AMBIENCE_REVERB_SPACES)[number];

export type AmbienceVec3 = readonly [number, number, number];

/** Resolved preset sound layer carried on the world manifest for engine runtimes. */
export interface WorldAmbienceLayerWire {
  /** Game-manifest `kind: 'sound'` asset id (e.g. `ambience/nature/river_current`). */
  readonly sound: string;
  readonly gain: number;
  readonly innerRadius: number;
  readonly outerRadius: number;
  /** Bitmask over WORLD_TIME_STAGES (dawn=1, noon=2, golden_hour=4, night=8). */
  readonly stageMask: number;
  readonly rainCoupling: number;
  readonly windCoupling: number;
  /** Seconds between plays `[minS, maxS]` for one-shots; omitted for looping layers. */
  readonly intervalS?: readonly [number, number];
}

export interface WorldAmbiencePresetWire {
  readonly layers: readonly WorldAmbienceLayerWire[];
}

interface AmbienceEmitterBase {
  readonly preset: AmbiencePresetId;
  readonly gainScale: number;
  readonly seed: string;
  /** Bitmask over WORLD_TIME_STAGES (dawn=1, noon=2, golden_hour=4, night=8). */
  readonly stageMask: number;
  /** Index into `ambience.enclosures[]`, or `-1` for outdoor emitters. */
  readonly enclosure: number;
}

/** Declarative world ambience emitter emitted by the unified ambient collector. */
export type WorldAmbienceEmitter = AmbienceEmitterBase &
  (
    | {
        readonly shape: 'point';
        readonly position: AmbienceVec3;
        readonly min?: never;
        readonly max?: never;
        readonly points?: never;
      }
    | {
        readonly shape: 'box';
        readonly min: AmbienceVec3;
        readonly max: AmbienceVec3;
        readonly position?: never;
        readonly points?: never;
      }
    | {
        readonly shape: 'polyline';
        readonly points: readonly AmbienceVec3[];
        readonly position?: never;
        readonly min?: never;
        readonly max?: never;
      }
  );

/** Indoor acoustic room volume derived from compiled structure rooms and openings. */
export interface WorldAmbienceEnclosure {
  readonly id: string;
  readonly min: AmbienceVec3;
  readonly max: AmbienceVec3;
  readonly space: AmbienceAcousticSpace;
  /** Acoustic openness in `[0, 1]` derived from doors, windows, and open arches. */
  readonly openness: number;
  /** Portal-free sorted unique indices of adjacent enclosures within the same building. */
  readonly adjacent: readonly number[];
}

/** Compiler and runtime share the weather condition carried by a bed's region. */
export const ambienceWeatherRegion = (condition: string) => `weather:${condition}`;
export const AMBIENCE_RAIN_REGION = ambienceWeatherRegion('rain');

/** Area-wide outdoor ambience bed bound to a world region or global weather layer. */
export interface WorldAmbienceBed {
  readonly preset: AmbiencePresetId;
  readonly region: string;
  /** World-axis limits, including cuts around indoor enclosures. */
  readonly min: AmbienceVec3;
  readonly max: AmbienceVec3;
  /** Intersect the limits with every plane: nx*x + ny*y + nz*z <= offset. */
  readonly clipPlanes: readonly (readonly [nx: number, ny: number, nz: number, offset: number])[];
  readonly gainScale: number;
  /** Bitmask over WORLD_TIME_STAGES (dawn=1, noon=2, golden_hour=4, night=8). */
  readonly stageMask: number;
  readonly seed: string;
}

/** Tests the compiled bed volume in world coordinates. */
export const ambienceBedContains = (
  { min, max, clipPlanes }: Pick<WorldAmbienceBed, 'min' | 'max' | 'clipPlanes'>,
  [x, y, z]: AmbienceVec3,
): boolean =>
  x >= min[0] &&
  x <= max[0] &&
  y >= min[1] &&
  y <= max[1] &&
  z >= min[2] &&
  z <= max[2] &&
  clipPlanes.every(([nx, ny, nz, offset]) => nx * x + ny * y + nz * z <= offset + 1e-8);

/** Closed `ambience` section emitted into `.world.json` manifests. */
export interface WorldAmbienceWire {
  readonly emitters: readonly WorldAmbienceEmitter[];
  readonly enclosures: readonly WorldAmbienceEnclosure[];
  readonly beds: readonly WorldAmbienceBed[];
  readonly presets: Readonly<Partial<Record<AmbiencePresetId, WorldAmbiencePresetWire>>>;
  readonly reverb?: Readonly<Partial<Record<AmbienceReverbSpace, string>>>;
}

/** Tier-invariant mixer constants shared by every runtime and verified by golden vectors. */
export interface AmbienceTuningSpec {
  /** Outdoor bed attenuation (dB) when listener is in a sealed enclosure (`openness = 0`). */
  readonly indoorOutdoorBedAttenDb: number;
  /** Outdoor bed low-pass cutoff (Hz) when listener is in a sealed enclosure (`openness = 0`). */
  readonly indoorOutdoorBedLpfHz: number;
  /** Full-band unoccluded low-pass cutoff (Hz). */
  readonly unoccludedLpfHz: number;
  /** Cross-enclosure attenuation (dB) across one sealed boundary (`openness = 0`). */
  readonly crossEnclosureAttenDb: number;
  /** Cross-enclosure low-pass cutoff (Hz) across one sealed boundary (`openness = 0`). */
  readonly crossEnclosureLpfHz: number;
  /** Attenuation (dB) between non-adjacent enclosures (`openness = 0`). */
  readonly indirectEnclosureAttenDb: number;
  /** Low-pass cutoff (Hz) between non-adjacent enclosures (`openness = 0`). */
  readonly indirectEnclosureLpfHz: number;
  /** Exponential crossfade time constant (seconds) for enclosure, stage, and weather transitions. */
  readonly crossfadeSeconds: number;
  /** Exponent shaping the smoothstep distance attenuation curve. */
  readonly distanceRolloffPower: number;
  /** Linear gain floor below which a voice is culled. */
  readonly audibleGainFloor: number;
  /** Priority bonus for emitters sharing the listener's current enclosure. */
  readonly enclosurePriorityBonus: number;
  /** Priority bonus for weather-coupled emitters while weather is active. */
  readonly weatherPriorityBonus: number;
}

export const WORLD_AMBIENCE_TUNING: AmbienceTuningSpec = Object.freeze({
  indoorOutdoorBedAttenDb: -12,
  indoorOutdoorBedLpfHz: 800,
  unoccludedLpfHz: 20000,
  crossEnclosureAttenDb: -14,
  crossEnclosureLpfHz: 700,
  indirectEnclosureAttenDb: -24,
  indirectEnclosureLpfHz: 420,
  crossfadeSeconds: 0.45,
  distanceRolloffPower: 1.5,
  audibleGainFloor: 0.002,
  enclosurePriorityBonus: 0.25,
  weatherPriorityBonus: 0.15,
});

export interface AmbiencePolylineProjection {
  readonly closest: AmbienceVec3;
  readonly distance: number;
  readonly segmentIndex: number;
  readonly t: number;
}

export interface AmbienceOcclusion {
  readonly gainDb: number;
  readonly gain: number;
  readonly lowPassHz: number;
}

export interface AmbiencePriorityInput {
  readonly effectiveGain: number;
  readonly distanceM: number;
  readonly outerRadiusM: number;
  readonly sameEnclosure: boolean;
  readonly weatherCoupled: boolean;
  readonly isBed: boolean;
}

const clampAmbience = (value: number, lo: number, hi: number): number =>
  value < lo ? lo : value > hi ? hi : value;

/** Converts decibels to linear amplitude gain, clamping `-120 dB` and below to silence. */
export const dbToLinearGain = (db: number): number => (db <= -120 ? 0 : Math.pow(10, db / 20));

/**
 * Smoothstep-powered distance attenuation curve:
 * - `1` at or inside `innerRadiusM`,
 * - `0` at or beyond `outerRadiusM`,
 * - C1-continuous rolloff `(1 - t^2 * (3 - 2t))^rolloffPower` between them.
 */
export const ambienceDistanceGain = (
  distanceM: number,
  innerRadiusM: number,
  outerRadiusM: number,
  rolloffPower = WORLD_AMBIENCE_TUNING.distanceRolloffPower,
): number => {
  if (distanceM <= innerRadiusM) return 1;
  if (outerRadiusM <= innerRadiusM || distanceM >= outerRadiusM) return 0;
  const t = (distanceM - innerRadiusM) / (outerRadiusM - innerRadiusM);
  const smooth = 1 - t * t * (3 - 2 * t);
  return Math.pow(smooth, rolloffPower);
};

/** Projects a 3D listener point onto the closest point along a polyline emitter (river/shore). */
export const projectPointToPolyline = (
  point: AmbienceVec3,
  points: readonly AmbienceVec3[],
): AmbiencePolylineProjection => {
  if (points.length === 0) {
    return { closest: [0, 0, 0], distance: Infinity, segmentIndex: 0, t: 0 };
  }
  const first = points[0]!;
  if (points.length === 1) {
    const dx = point[0] - first[0];
    const dy = point[1] - first[1];
    const dz = point[2] - first[2];
    return { closest: first, distance: Math.hypot(dx, dy, dz), segmentIndex: 0, t: 0 };
  }
  let bestDistSq = Infinity;
  let bestClosest: AmbienceVec3 = first;
  let bestSegment = 0;
  let bestT = 0;
  for (let i = 0; i < points.length - 1; i += 1) {
    const a = points[i]!;
    const b = points[i + 1]!;
    const abx = b[0] - a[0];
    const aby = b[1] - a[1];
    const abz = b[2] - a[2];
    const lenSq = abx * abx + aby * aby + abz * abz;
    const rawT =
      lenSq > 1e-12
        ? ((point[0] - a[0]) * abx + (point[1] - a[1]) * aby + (point[2] - a[2]) * abz) / lenSq
        : 0;
    const t = clampAmbience(rawT, 0, 1);
    const cx = a[0] + abx * t;
    const cy = a[1] + aby * t;
    const cz = a[2] + abz * t;
    const dx = point[0] - cx;
    const dy = point[1] - cy;
    const dz = point[2] - cz;
    const distSq = dx * dx + dy * dy + dz * dz;
    if (distSq < bestDistSq) {
      bestDistSq = distSq;
      bestClosest = [cx, cy, cz];
      bestSegment = i;
      bestT = t;
    }
  }
  return {
    closest: bestClosest,
    distance: Math.sqrt(bestDistSq),
    segmentIndex: bestSegment,
    t: bestT,
  };
};

const interpolateOcclusion = (
  sealed: number,
  attenDb: number,
  lpfHz: number,
): AmbienceOcclusion => {
  const s = clampAmbience(sealed, 0, 1);
  const gainDb = attenDb * s;
  const lowPassHz =
    WORLD_AMBIENCE_TUNING.unoccludedLpfHz *
    Math.pow(lpfHz / WORLD_AMBIENCE_TUNING.unoccludedLpfHz, s);
  return { gainDb, gain: dbToLinearGain(gainDb), lowPassHz };
};

/**
 * Outdoor bed occlusion for an indoor listener: `-12 dB` and `800 Hz` low-pass when
 * `openness = 0`, smoothly scaling to unoccluded (`0 dB`, `20000 Hz`) at `openness = 1`
 * or when `listenerEnclosureOpenness === null` (outdoor listener).
 */
export const outdoorBedOcclusion = (
  listenerEnclosureOpenness: number | null,
): AmbienceOcclusion => {
  if (listenerEnclosureOpenness === null) {
    return { gainDb: 0, gain: 1, lowPassHz: WORLD_AMBIENCE_TUNING.unoccludedLpfHz };
  }
  const sealed = 1 - clampAmbience(listenerEnclosureOpenness, 0, 1);
  return interpolateOcclusion(
    sealed,
    WORLD_AMBIENCE_TUNING.indoorOutdoorBedAttenDb,
    WORLD_AMBIENCE_TUNING.indoorOutdoorBedLpfHz,
  );
};

/**
 * Occlusion between a listener enclosure (`-1` outdoor, `>= 0` enclosure index) and an emitter
 * enclosure (`-1` outdoor, `>= 0` enclosure index), using portal-free adjacency and openness.
 */
export const crossEnclosureOcclusion = (
  listenerEnclosure: number,
  emitterEnclosure: number,
  enclosures: readonly Pick<WorldAmbienceEnclosure, 'openness' | 'adjacent'>[],
): AmbienceOcclusion => {
  if (listenerEnclosure === emitterEnclosure) {
    return { gainDb: 0, gain: 1, lowPassHz: WORLD_AMBIENCE_TUNING.unoccludedLpfHz };
  }
  if (listenerEnclosure < 0 || emitterEnclosure < 0) {
    const enc = enclosures[listenerEnclosure >= 0 ? listenerEnclosure : emitterEnclosure];
    const openness = clampAmbience(enc ? enc.openness : 0, 0, 1);
    return interpolateOcclusion(
      1 - openness,
      WORLD_AMBIENCE_TUNING.crossEnclosureAttenDb,
      WORLD_AMBIENCE_TUNING.crossEnclosureLpfHz,
    );
  }
  const a = enclosures[listenerEnclosure];
  const b = enclosures[emitterEnclosure];
  const openA = clampAmbience(a ? a.openness : 0, 0, 1);
  const openB = clampAmbience(b ? b.openness : 0, 0, 1);
  const adjacent =
    (a?.adjacent.includes(emitterEnclosure) ?? false) ||
    (b?.adjacent.includes(listenerEnclosure) ?? false);
  if (adjacent) {
    return interpolateOcclusion(
      1 - 0.5 * (openA + openB),
      WORLD_AMBIENCE_TUNING.crossEnclosureAttenDb,
      WORLD_AMBIENCE_TUNING.crossEnclosureLpfHz,
    );
  }
  return interpolateOcclusion(
    1 - 0.5 * Math.min(openA, openB),
    WORLD_AMBIENCE_TUNING.indirectEnclosureAttenDb,
    WORLD_AMBIENCE_TUNING.indirectEnclosureLpfHz,
  );
};

/** Frame-rate-independent exponential smoothing factor for ambience crossfades. */
export const ambienceCrossfadeAlpha = (
  dtSeconds: number,
  crossfadeSeconds = WORLD_AMBIENCE_TUNING.crossfadeSeconds,
): number => {
  if (dtSeconds <= 0) return 0;
  if (crossfadeSeconds <= 0) return 1;
  return 1 - Math.exp(-dtSeconds / crossfadeSeconds);
};

/**
 * Deterministic voice priority score (higher wins when capping active voices to
 * `LOOK_QUALITY_TIERS[tier].ambientVoicesMax`). Returns `0` below `audibleGainFloor`.
 */
export const ambienceVoicePriority = (input: AmbiencePriorityInput): number => {
  if (input.effectiveGain <= WORLD_AMBIENCE_TUNING.audibleGainFloor) return 0;
  const proximity =
    input.outerRadiusM > 0 ? clampAmbience(1 - input.distanceM / input.outerRadiusM, 0, 1) : 1;
  const base = input.effectiveGain * (0.65 + 0.35 * proximity);
  const enclosureBonus = input.sameEnclosure ? WORLD_AMBIENCE_TUNING.enclosurePriorityBonus : 0;
  const weatherBonus = input.weatherCoupled ? WORLD_AMBIENCE_TUNING.weatherPriorityBonus : 0;
  const bedOffset = input.isBed ? -0.05 : 0;
  return Math.max(0, base + enclosureBonus + weatherBonus + bedOffset);
};
