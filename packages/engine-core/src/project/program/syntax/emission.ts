import { linearChannelToSrgb, srgbChannelToLinear } from '@ashfox/internal-contracts';
import { modSchema, num, req } from './schemaDsl';

/** Canonical linear emission record shared across blocks, surfaces, bakers, and runtimes. */
export interface EmissionRecord {
  /** Linear scene-unit intensity (`>= 0`). Zero emits no light. */
  readonly intensity: number;
  /** Linear nonnegative RGB emission colour. */
  readonly color: readonly [number, number, number];
  /** Emission influence radius in metres (`>= 0`). Zero emits no light. */
  readonly radius: number;
}

/** Default metric radius when normalizing legacy numeric surface emission without a radius. */
export const DEFAULT_SURFACE_EMISSION_RADIUS_M = 6;

const VEC3_NONNEG = { kind: 'vec3', unit: 'none', min: 0 } as const;

export const emissionSchema = modSchema(
  'emission',
  'Physical linear emission',
  'intensity = 1.2; color = (1, 0.6308, 0.2159); radius = 8m;',
  {
    intensity: req(num(0), 'Emission intensity in linear scene units.'),
    color: req(VEC3_NONNEG, 'Linear nonnegative RGB emission colour.'),
    radius: req(num(0, undefined, 'metre'), 'Emission radius in metres.'),
  },
  { name: 'WarmLantern' },
);

export const freezeEmission = (
  intensity: number,
  color: readonly [number, number, number],
  radius: number,
): EmissionRecord =>
  Object.freeze({
    intensity,
    color: Object.freeze([color[0], color[1], color[2]] as const),
    radius,
  });

export const hexToLinearRgb = (hex: string): readonly [number, number, number] => {
  const clean = hex.startsWith('#') ? hex.slice(1) : hex;
  if (clean.length !== 6) return [1, 1, 1];
  const r = Number.parseInt(clean.slice(0, 2), 16) / 255;
  const g = Number.parseInt(clean.slice(2, 4), 16) / 255;
  const b = Number.parseInt(clean.slice(4, 6), 16) / 255;
  return [srgbChannelToLinear(r), srgbChannelToLinear(g), srgbChannelToLinear(b)];
};

const byteHex = (channel: number): string =>
  Math.round(Math.max(0, Math.min(1, linearChannelToSrgb(channel))) * 255)
    .toString(16)
    .padStart(2, '0');

export const linearRgbToHex = (rgb: readonly [number, number, number]): string =>
  `#${byteHex(rgb[0])}${byteHex(rgb[1])}${byteHex(rgb[2])}`;

/** Canonical linear equivalents of legacy named block emission profiles. */
export const EMISSION_PROFILES: Readonly<Record<string, EmissionRecord>> = Object.freeze({
  soul: freezeEmission(1.15, [0.1878, 0.8308, 1], 7),
  warm: freezeEmission(1.2, [1, 0.6308, 0.2159], 8),
  fire: freezeEmission(1.35, [1, 0.3763, 0.0908], 9),
  furnace: freezeEmission(0.95, [1, 0.305, 0.0704], 6),
  torch: freezeEmission(0.95, [1, 0.5457, 0.1559], 6),
});

export const EMISSION_PROFILE_NAMES = Object.freeze(Object.keys(EMISSION_PROFILES));

export const isFiniteEmission = (value: EmissionRecord): boolean =>
  Number.isFinite(value.intensity) &&
  value.intensity >= 0 &&
  Number.isFinite(value.radius) &&
  value.radius >= 0 &&
  value.color.length === 3 &&
  value.color.every((c) => Number.isFinite(c) && c >= 0);

/** Emits any HDR/surface or direct light contribution. */
export const emissionEmits = (
  emission: EmissionRecord | null | undefined,
): emission is EmissionRecord =>
  Boolean(
    emission &&
    emission.intensity > 0 &&
    (emission.color[0] > 0 || emission.color[1] > 0 || emission.color[2] > 0),
  );

/** Emits a finite-radius point/baked light seed. */
export const emissionEmitsPointLight = (
  emission: EmissionRecord | null | undefined,
): emission is EmissionRecord => emissionEmits(emission) && emission.radius > 0;

export const normalizeLegacyEmissionProfile = (name: string): EmissionRecord | undefined =>
  Object.hasOwn(EMISSION_PROFILES, name) ? EMISSION_PROFILES[name] : undefined;
