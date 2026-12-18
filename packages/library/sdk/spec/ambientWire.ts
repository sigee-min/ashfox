/** Closed wire validation for the compiled visual ambient emitter and preset records. */
import {
  AMBIENT_BLEND_MODES,
  effectRules,
  AMBIENT_EMITTER_SHAPES,
  AMBIENT_SPRITE_SHAPES,
} from './ambient.ts';
import { WORLD_PRECIP_KINDS } from './wetness.ts';
import {
  wireRecordError,
  isWireRecord,
  wireOptional,
  wireRequired,
  type WireTable,
} from './wire.ts';
import { failWorldWire } from './worldWire.ts';

/** Closed key set of one `worldState.life.ambientPresets[id]` entry. */
export const WORLD_AMBIENT_PRESET_WIRE = {
  initSpeedY: wireOptional('finite'),
  spreadSpeed: wireOptional('nonneg'),
  requiresRadius: wireOptional('flag'),
  condition: wireOptional('text'),
  spawnRate: wireRequired('positive'),
  lifetime: wireRequired('positive'),
  sizeStart: wireRequired('nonneg'),
  sizeEnd: wireRequired('nonneg'),
  colorStart: wireRequired('text'),
  colorEnd: wireRequired('text'),
  alphaStart: wireRequired('nonneg'),
  alphaEnd: wireRequired('nonneg'),
  blend: wireRequired('enum', AMBIENT_BLEND_MODES),
  buoyancy: wireRequired('finite'),
  drag: wireRequired('nonneg'),
  windCoupling: wireRequired('nonneg'),
  curlStrength: wireRequired('nonneg'),
  lit: wireRequired('flag'),
  emissiveGain: wireRequired('nonneg'),
  softFade: wireRequired('nonneg'),
  sprite: wireRequired('enum', AMBIENT_SPRITE_SHAPES),
} as const satisfies WireTable;

/** Closed key set of one `worldState.life.ambientEmitters[]` entry. */
export const WORLD_AMBIENT_EMITTER_WIRE = {
  preset: wireRequired('text'),
  shape: wireRequired('enum', AMBIENT_EMITTER_SHAPES),
  position: wireOptional('vec3'),
  min: wireOptional('vec3'),
  max: wireOptional('vec3'),
  rateScale: wireRequired('positive'),
  seed: wireRequired('text'),
  radius: wireOptional('positive'),
  stageMask: wireRequired('count', undefined, { max: 15 }),
  lightRef: wireOptional('text'),
} as const satisfies WireTable;

export const WORLD_WEATHER_RESPONSE_WIRE = {
  wetness: wireRequired('nonneg', undefined, { max: 1 }),
  cloud: wireRequired('nonneg', undefined, { max: 1 }),
  impact: wireRequired('text', undefined, { nullable: true }),
} as const satisfies WireTable;

export const WORLD_WEATHER_PRESET_WIRE = {
  response: wireOptional('record', undefined, { ref: 'WeatherResponse' }),
  precipKind: wireRequired('enum', WORLD_PRECIP_KINDS),
} as const satisfies WireTable;

export const WORLD_AMBIENT_WIRES = {
  AmbientPreset: WORLD_AMBIENT_PRESET_WIRE,
  AmbientEmitter: WORLD_AMBIENT_EMITTER_WIRE,
  WeatherResponse: WORLD_WEATHER_RESPONSE_WIRE,
  WeatherPreset: WORLD_WEATHER_PRESET_WIRE,
} as const;

const checkAmbientEmitterSemantics = (
  rec: Readonly<Record<string, unknown>>,
  index: number,
  presets: unknown,
): void => {
  const label = `worldState.life.ambientEmitters[${index}]`;
  const id = String(rec.preset);
  const preset = isWireRecord(presets) && Object.hasOwn(presets, id) ? presets[id] : undefined;
  const needsRadius = isWireRecord(preset)
    ? (preset.requiresRadius ?? effectRules[id]?.requiresRadius)
    : effectRules[id]?.requiresRadius;
  if (needsRadius) {
    if (rec.shape !== 'point' || !('radius' in rec))
      failWorldWire(label + ' preset requires point shape and radius');
  } else if ('radius' in rec) {
    failWorldWire(label + ' radius is invalid for this preset');
  }
  if (rec.shape === 'point') {
    if (!('position' in rec)) failWorldWire(`${label} point shape requires position`);
    if ('min' in rec || 'max' in rec)
      failWorldWire(`${label} point shape must not declare min/max`);
    return;
  }
  if ('position' in rec)
    failWorldWire(`${label} ${String(rec.shape)} shape must not declare position`);
  if (!('min' in rec) || !('max' in rec)) {
    failWorldWire(`${label} ${String(rec.shape)} shape requires min and max`);
  }
  const min = rec.min as readonly number[];
  const max = rec.max as readonly number[];
  if (min[0]! > max[0]! || min[1]! > max[1]! || min[2]! > max[2]!) {
    failWorldWire(`${label} min must not exceed max`);
  }
};

/** Validates cross-field ambient emitter/preset semantics after schema traversal. */
export const checkLifeAmbientEmitters = (life: Readonly<Record<string, unknown>>): void => {
  const emitters = life.ambientEmitters as readonly Readonly<Record<string, unknown>>[];
  const usedPresets = new Set<string>();
  emitters.forEach((entry, index) => {
    checkAmbientEmitterSemantics(entry, index, life.ambientPresets);
    usedPresets.add(String(entry.preset));
  });
  const raw = life.ambientPresets;
  if (raw === undefined) {
    if (usedPresets.size > 0) {
      failWorldWire('worldState.life.ambientPresets is required when ambientEmitters is non-empty');
    }
    return;
  }
  const presets = raw as Readonly<Record<string, Readonly<Record<string, unknown>>>>;
  for (const [key, row] of Object.entries(presets)) {
    if (
      !Object.hasOwn(effectRules, key) ||
      ['condition', 'initSpeedY', 'spreadSpeed', 'requiresRadius'].some((k) => k in row)
    ) {
      if (!('requiresRadius' in row && 'initSpeedY' in row && 'spreadSpeed' in row)) {
        failWorldWire(
          `worldState.life.ambientPresets.${key} is not a known preset id or a complete effect`,
        );
      }
    }
  }
  for (const preset of usedPresets) {
    if (!Object.hasOwn(presets, preset)) {
      failWorldWire(`worldState.life.ambientPresets is missing used preset "${preset}"`);
    }
  }
};

function checkResponseSemantics(
  row: Readonly<Record<string, unknown>>,
  index: number,
  presets: unknown,
): void {
  if (!isWireRecord(row.response)) return;
  const label = `worldState.weatherPresets[${index}].response`;
  const r = row.response;
  if (row.precipPreset == null) {
    if (r.impact !== null) failWorldWire(label + ' impact requires precipitation');
    return;
  }
  if (row.precipKind === 'none') failWorldWire(label + ' invalid effect');
  if (row.precipIntensity === 0) return;
  for (const id of [row.precipPreset, r.impact]) {
    if (id === null) continue;
    if (typeof id !== 'string' || !id || !isWireRecord(presets) || !Object.hasOwn(presets, id))
      failWorldWire(label + ' unresolved effect');
  }
}

export function checkWorldWeather(state: unknown): void {
  if (!isWireRecord(state) || !('weatherPresets' in state)) return;
  if (!Array.isArray(state.weatherPresets))
    throw new TypeError('World manifest: worldState.weatherPresets must be a list');
  const presets = isWireRecord(state.life) ? state.life.ambientPresets : undefined;
  state.weatherPresets.forEach((row: unknown, index: number) => {
    const error = wireRecordError(
      row,
      WORLD_WEATHER_PRESET_WIRE,
      `worldState.weatherPresets[${index}]`,
      false,
      WORLD_AMBIENT_WIRES,
    );
    if (error) throw new TypeError(`World manifest: ${error}`);
    if (isWireRecord(row)) checkResponseSemantics(row, index, presets);
  });
}
