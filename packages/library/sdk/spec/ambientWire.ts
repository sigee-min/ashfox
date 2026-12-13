/** Closed wire validation for the compiled visual ambient emitter and preset records. */
import {
  AMBIENT_BLEND_MODES,
  AMBIENT_PRESET_RULES,
  type AmbientPresetId,
  AMBIENT_EMITTER_SHAPES,
  AMBIENT_PRESET_IDS,
  AMBIENT_SPRITE_SHAPES,
} from './ambient.ts';
import { isWireRecord, wireOptional, wireRequired, type WireTable } from './wire.ts';
import { checkWireRecord, failWorldWire } from './worldWire.ts';

/** Closed key set of one `worldState.life.ambientPresets[id]` entry. */
export const WORLD_AMBIENT_PRESET_WIRE = {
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
export const ambientEmitterWire = (ids: readonly string[]) =>
  ({
    preset: wireRequired('enum', ids),
    shape: wireRequired('enum', AMBIENT_EMITTER_SHAPES),
    position: wireOptional('vec3'),
    min: wireOptional('vec3'),
    max: wireOptional('vec3'),
    rateScale: wireRequired('positive'),
    seed: wireRequired('text'),
    radius: wireOptional('positive'),
    stageMask: wireRequired('count'),
    lightRef: wireOptional('text'),
  }) as const satisfies WireTable;
export const WORLD_AMBIENT_EMITTER_WIRE = ambientEmitterWire(AMBIENT_PRESET_IDS);

const checkAmbientEmitter = (raw: unknown, index: number): void => {
  const label = `worldState.life.ambientEmitters[${index}]`;
  const rec = checkWireRecord(raw, WORLD_AMBIENT_EMITTER_WIRE, label, true);
  if (Number(rec.stageMask) > 15) failWorldWire(`${label}.stageMask must be in 1..15`);
  if (AMBIENT_PRESET_RULES[rec.preset as AmbientPresetId].requiresRadius) {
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
    if (!(AMBIENT_PRESET_IDS as readonly string[]).includes(key)) {
      failWorldWire(`worldState.life.ambientPresets.${key} is not a known preset id`);
    }
    checkWireRecord(
      presets[key],
      WORLD_AMBIENT_PRESET_WIRE,
      `worldState.life.ambientPresets.${key}`,
      true,
    );
  }
  for (const preset of usedPresets) {
    if (!(preset in presets)) {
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
    checkAmbientEmitter(entry, index);
    usedPresets.add(String((entry as Readonly<Record<string, unknown>>).preset));
  });
  checkLifeAmbientPresets(life, usedPresets);
};
