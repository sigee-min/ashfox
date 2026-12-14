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

const checkAmbientEmitter = (raw: unknown, index: number, presets: unknown): void => {
  const label = `worldState.life.ambientEmitters[${index}]`;
  const rec = checkWireRecord(raw, WORLD_AMBIENT_EMITTER_WIRE, label, true);
  if (Number(rec.stageMask) > 15) failWorldWire(`${label}.stageMask must be in 1..15`);
  const id = String(rec.preset);
  const preset = isWireRecord(presets) && Object.hasOwn(presets, id) ? presets[id] : undefined;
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

const checkLifeAmbientPresets = (
  life: Readonly<Record<string, unknown>>,
  usedPresets: ReadonlySet<string>,
): void => {
  const raw = life.ambientPresets;
  if (raw === undefined) {
    if (usedPresets.size > 0) {
      failWorldWire('worldState.life.ambientPresets is required when ambientEmitters is non-empty');
    }
    return;
  }
  if (!isWireRecord(raw)) failWorldWire('worldState.life.ambientPresets must be an object');
  const presets = raw as Readonly<Record<string, unknown>>;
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
          'worldState.life.ambientPresets.' +
            key +
            ' is not a known preset id or a complete effect',
        );
    }
  }
  for (const preset of usedPresets) {
    if (!Object.hasOwn(presets, preset)) {
      failWorldWire(`worldState.life.ambientPresets is missing used preset "${preset}"`);
    }
  }
};
export const checkLifeAmbientEmitters = (life: Readonly<Record<string, unknown>>): void => {
  if ('smoke' in life) failWorldWire('worldState.life.smoke is removed; use ambientEmitters');
  if (!Array.isArray(life.ambientEmitters)) {
    failWorldWire('worldState.life.ambientEmitters must be a list');
  }
  const usedPresets = new Set<string>();
  (life.ambientEmitters as readonly unknown[]).forEach((entry, index) => {
    checkAmbientEmitter(entry, index, life.ambientPresets);
    usedPresets.add(String((entry as Readonly<Record<string, unknown>>).preset));
  });
  checkLifeAmbientPresets(life, usedPresets);
};

export const WORLD_WEATHER_RESPONSE_WIRE = {
  wetness: wireRequired('nonneg'),
  cloud: wireRequired('nonneg'),
} as const satisfies WireTable;

export const WORLD_WEATHER_PRESET_WIRE = {
  response: wireOptional('record'),
  precipKind: wireRequired('enum', WORLD_PRECIP_KINDS),
} as const satisfies WireTable;

function checkResponse(
  row: Readonly<Record<string, unknown>>,
  index: number,
  presets: unknown,
): void {
  if (!isWireRecord(row.response)) return;
  const label = 'worldState.weatherPresets[' + index + '].response';
  const r = row.response;
  const error = wireRecordError(r, WORLD_WEATHER_RESPONSE_WIRE, label, false);
  if (error) failWorldWire(error);
  if (
    Object.keys(r).length !== 3 ||
    !Object.hasOwn(r, 'impact') ||
    Number(r.wetness) > 1 ||
    Number(r.cloud) > 1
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
    );
    if (error) throw new TypeError(`World manifest: ${error}`);
    if (isWireRecord(row)) checkResponse(row, index, presets);
  });
}
