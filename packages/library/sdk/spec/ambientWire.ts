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
import { checkWireRecord, failWorldWire } from './worldWire.ts';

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
  stageMask: wireRequired('count'),
  lightRef: wireOptional('text'),
} as const satisfies WireTable;

export const checkLifeAmbientEmitters = (life: Readonly<Record<string, unknown>>): void => {
  if (!Array.isArray(life.ambientEmitters)) {
    failWorldWire('worldState.life.ambientEmitters must be a list');
  }
  const presetsRaw = life.ambientPresets;
  const usedPresets = new Set<string>();
  (life.ambientEmitters as readonly unknown[]).forEach((entry, index) => {
    const label = `worldState.life.ambientEmitters[${index}]`;
    const rec = checkWireRecord(entry, WORLD_AMBIENT_EMITTER_WIRE, label, true);
    if (Number(rec.stageMask) > 15) failWorldWire(`${label}.stageMask must be in 1..15`);
    const id = String(rec.preset);
    const preset =
      isWireRecord(presetsRaw) && Object.hasOwn(presetsRaw, id) ? presetsRaw[id] : undefined;
    if (
      isWireRecord(preset)
        ? (preset.requiresRadius ?? effectRules[id]?.requiresRadius)
        : effectRules[id]?.requiresRadius
    ) {
      if (rec.shape !== 'point' || !('radius' in rec))
        failWorldWire(label + ' preset requires point shape and radius');
    } else if ('radius' in rec) {
      failWorldWire(label + ' radius is invalid for this preset');
    }
    if (rec.shape === 'point') {
      if (!('position' in rec)) failWorldWire(`${label} point shape requires position`);
      if ('min' in rec || 'max' in rec)
        failWorldWire(`${label} point shape must not declare min/max`);
    } else {
      if ('position' in rec)
        failWorldWire(`${label} ${String(rec.shape)} shape must not declare position`);
      if (!('min' in rec) || !('max' in rec))
        failWorldWire(`${label} ${String(rec.shape)} shape requires min and max`);
      const min = rec.min as readonly number[];
      const max = rec.max as readonly number[];
      if (min[0]! > max[0]! || min[1]! > max[1]! || min[2]! > max[2]!)
        failWorldWire(`${label} min must not exceed max`);
    }
    usedPresets.add(id);
  });
  if (presetsRaw === undefined) {
    if (usedPresets.size > 0)
      failWorldWire('worldState.life.ambientPresets is required when ambientEmitters is non-empty');
    return;
  }
  if (!isWireRecord(presetsRaw)) failWorldWire('worldState.life.ambientPresets must be an object');
  const presets = presetsRaw as Readonly<Record<string, unknown>>;
  for (const key of Object.keys(presets)) {
    const row = checkWireRecord(
      presets[key],
      WORLD_AMBIENT_PRESET_WIRE,
      `worldState.life.ambientPresets.${key}`,
      true,
    );
    if (
      !Object.hasOwn(effectRules, key) ||
      ['condition', 'initSpeedY', 'spreadSpeed', 'requiresRadius'].some((k) => k in row)
    ) {
      if (!('requiresRadius' in row && 'initSpeedY' in row && 'spreadSpeed' in row))
        failWorldWire(
          `worldState.life.ambientPresets.${key} is not a known preset id or a complete effect`,
        );
    }
  }
  for (const preset of usedPresets) {
    if (!Object.hasOwn(presets, preset))
      failWorldWire(`worldState.life.ambientPresets is missing used preset "${preset}"`);
  }
};

export const WORLD_WEATHER_RESPONSE_WIRE = {
  wetness: wireRequired('nonneg'),
  cloud: wireRequired('nonneg'),
  rain: wireOptional('nonneg'),
  puddleLevel: wireOptional('nonneg'),
  rippleRate: wireOptional('nonneg'),
} as const satisfies WireTable;

const WEATHER_RESPONSE_KEYS = new Set([
  'wetness',
  'cloud',
  'impact',
  'rain',
  'puddleLevel',
  'rippleRate',
]);

export const WORLD_WEATHER_PRESET_WIRE = {
  response: wireOptional('record'),
  precipKind: wireRequired('enum', WORLD_PRECIP_KINDS),
} as const satisfies WireTable;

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
    );
    if (error) throw new TypeError(`World manifest: ${error}`);
    if (!isWireRecord(row) || !isWireRecord(row.response)) return;
    const label = `worldState.weatherPresets[${index}].response`;
    const r = row.response;
    const unknown = Object.keys(r).find((key) => !WEATHER_RESPONSE_KEYS.has(key));
    if (unknown !== undefined) failWorldWire(`${label} has unknown field '${unknown}'`);
    const rErr = wireRecordError(r, WORLD_WEATHER_RESPONSE_WIRE, label, false);
    if (rErr) failWorldWire(rErr);
    if (
      !Object.hasOwn(r, 'impact') ||
      (r.impact !== null && (typeof r.impact !== 'string' || r.impact.length === 0)) ||
      Number(r.wetness) > 1 ||
      Number(r.cloud) > 1 ||
      (Object.hasOwn(r, 'rain') && Number(r.rain) > 1) ||
      (Object.hasOwn(r, 'puddleLevel') && Number(r.puddleLevel) > 1)
    )
      failWorldWire(label + ' invalid response');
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
  });
}
