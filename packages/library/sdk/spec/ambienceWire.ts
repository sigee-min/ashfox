/**
 * Closed wire schema validator for the `.world.json` `ambience` section (Layer 1 SSOT).
 *
 * Inlined ahead of `worldManifest.ts` in generated SDK bundles so `readWorldManifest`
 * validates `manifest.ambience` fail-closed across every engine.
 */

import {
  AMBIENCE_ACOUSTIC_SPACES,
  AMBIENCE_EMITTER_SHAPES,
  AMBIENCE_REVERB_SPACES,
  ambienceWeatherRegion,
} from './ambience.ts';
import { AMBIENT_RAIN_CONDITION } from './ambient.ts';
import { isWireWhole, wireOptional, wireRequired, type WireTable } from './wire.ts';
import { checkWireRecord, failWorldWire } from './worldWire.ts';

export const AMBIENCE_RAIN_REGION = ambienceWeatherRegion(AMBIENT_RAIN_CONDITION);

const WORLD_AMBIENCE_WIRE = {
  emitters: wireRequired('list', undefined, { items: 'AmbienceEmitter' }),
  enclosures: wireRequired('list', undefined, { items: 'AmbienceEnclosure' }),
  beds: wireRequired('list', undefined, { items: 'AmbienceBed' }),
  presets: wireRequired('record', undefined, { values: 'AmbiencePreset' }),
  reverb: wireOptional('record', undefined, { ref: 'AmbienceReverb' }),
} as const satisfies WireTable;

const WORLD_AMBIENCE_EMITTER_WIRE = {
  preset: wireRequired('text'),
  shape: wireRequired('enum', AMBIENCE_EMITTER_SHAPES),
  position: wireOptional('vec3'),
  min: wireOptional('vec3'),
  max: wireOptional('vec3'),
  points: wireOptional('list'),
  gainScale: wireRequired('positive'),
  seed: wireRequired('text'),
  stageMask: wireRequired('count', undefined, { max: 15 }),
  enclosure: wireRequired('finite'),
} as const satisfies WireTable;

const WORLD_AMBIENCE_ENCLOSURE_WIRE = {
  id: wireRequired('text'),
  min: wireRequired('vec3'),
  max: wireRequired('vec3'),
  space: wireRequired('enum', AMBIENCE_ACOUSTIC_SPACES),
  openness: wireRequired('nonneg', undefined, { max: 1 }),
  adjacent: wireRequired('list'),
} as const satisfies WireTable;

const WORLD_AMBIENCE_BED_WIRE = {
  preset: wireRequired('text'),
  region: wireRequired('text'),
  min: wireRequired('vec3'),
  max: wireRequired('vec3'),
  clipPlanes: wireRequired('list'),
  gainScale: wireRequired('positive'),
  stageMask: wireRequired('count', undefined, { max: 15 }),
  seed: wireRequired('text'),
} as const satisfies WireTable;

const WORLD_AMBIENCE_PRESET_WIRE = {
  layers: wireRequired('list', undefined, { items: 'AmbienceLayer', nonEmpty: true }),
} as const satisfies WireTable;

const WORLD_AMBIENCE_LAYER_WIRE = {
  sound: wireRequired('text'),
  gain: wireRequired('positive', undefined, { max: 1 }),
  innerRadius: wireRequired('positive', undefined, { unit: 'm' }),
  outerRadius: wireRequired('positive', undefined, { unit: 'm' }),
  stageMask: wireRequired('count', undefined, { max: 15 }),
  rainCoupling: wireRequired('nonneg'),
  windCoupling: wireRequired('nonneg'),
  intervalS: wireOptional('list', undefined, { unit: 's' }),
} as const satisfies WireTable;

const WORLD_AMBIENCE_REVERB_WIRE = Object.fromEntries(
  AMBIENCE_REVERB_SPACES.map((space) => [space, wireOptional('text')]),
) satisfies WireTable;

/** Closed ambience table definitions projected into native SDK readers. */
export const WORLD_AMBIENCE_WIRES = {
  Ambience: WORLD_AMBIENCE_WIRE,
  AmbienceEmitter: WORLD_AMBIENCE_EMITTER_WIRE,
  AmbienceEnclosure: WORLD_AMBIENCE_ENCLOSURE_WIRE,
  AmbienceBed: WORLD_AMBIENCE_BED_WIRE,
  AmbiencePreset: WORLD_AMBIENCE_PRESET_WIRE,
  AmbienceLayer: WORLD_AMBIENCE_LAYER_WIRE,
  AmbienceReverb: WORLD_AMBIENCE_REVERB_WIRE,
} as const;

const checkOrderedBox = (min: readonly number[], max: readonly number[], label: string): void => {
  if (min[0]! > max[0]! || min[1]! > max[1]! || min[2]! > max[2]!) {
    failWorldWire(`${label} min must not exceed max`);
  }
};

const isVec3Point = (v: unknown): boolean =>
  Array.isArray(v) && v.length === 3 && v.every((n) => typeof n === 'number' && Number.isFinite(n));

const checkAmbienceEnclosures = (enclosures: readonly Record<string, unknown>[]): void => {
  const total = enclosures.length;
  enclosures.forEach((rec, index) => {
    const label = `ambience.enclosures[${index}]`;
    checkOrderedBox(rec.min as readonly number[], rec.max as readonly number[], label);
    const seen = new Set<number>();
    (rec.adjacent as readonly unknown[]).forEach((target, i) => {
      if (!isWireWhole(target, 0) || Number(target) >= total || Number(target) === index) {
        failWorldWire(`${label}.adjacent[${i}] is not a valid neighbour index`);
      }
      const targetIndex = Number(target);
      if (seen.has(targetIndex)) failWorldWire(`${label}.adjacent[${i}] is duplicated`);
      seen.add(targetIndex);
    });
  });
  for (let i = 0; i < total; i += 1) {
    for (const j of enclosures[i]!.adjacent as readonly number[]) {
      if (!(enclosures[j]!.adjacent as readonly number[]).includes(i)) {
        failWorldWire(`ambience.enclosures[${i}].adjacent references ${j} asymmetrically`);
      }
    }
  }
};

const checkAmbienceGeometry = (rec: Readonly<Record<string, unknown>>, label: string): void => {
  if (rec.shape === 'point') {
    if (!('position' in rec) || 'min' in rec || 'max' in rec || 'points' in rec) {
      failWorldWire(`${label} point shape requires only position`);
    }
    return;
  }
  if (rec.shape === 'box') {
    if ('position' in rec || 'points' in rec || !('min' in rec) || !('max' in rec)) {
      failWorldWire(`${label} box shape requires only min and max`);
    }
    checkOrderedBox(rec.min as readonly number[], rec.max as readonly number[], label);
    return;
  }
  if ('position' in rec || 'min' in rec || 'max' in rec || !Array.isArray(rec.points)) {
    failWorldWire(`${label} polyline shape requires only points`);
  }
  const pts = rec.points as readonly unknown[];
  if (pts.length < 2 || !pts.every(isVec3Point)) {
    failWorldWire(`${label}.points must contain at least 2 finite vec3 points`);
  }
};

const isBedClipPlane = (plane: unknown): boolean =>
  Array.isArray(plane) &&
  plane.length === 4 &&
  plane.every((n) => typeof n === 'number' && Number.isFinite(n)) &&
  (plane[0] !== 0 || plane[1] !== 0 || plane[2] !== 0);

const checkAmbienceLayerSemantics = (
  rec: Readonly<Record<string, unknown>>,
  label: string,
): void => {
  if (Number(rec.innerRadius) >= Number(rec.outerRadius)) {
    failWorldWire(`${label}.innerRadius must be less than outerRadius`);
  }
  if ('intervalS' in rec) {
    const iv = rec.intervalS as readonly unknown[];
    if (
      iv.length !== 2 ||
      typeof iv[0] !== 'number' ||
      typeof iv[1] !== 'number' ||
      !Number.isFinite(iv[0]) ||
      !Number.isFinite(iv[1]) ||
      iv[0] <= 0 ||
      iv[0] >= iv[1]
    ) {
      failWorldWire(`${label}.intervalS must be [minS, maxS] with 0 < minS < maxS`);
    }
  }
};

const boxesOverlap3d = (
  aMin: readonly number[],
  aMax: readonly number[],
  bMin: readonly number[],
  bMax: readonly number[],
): boolean =>
  aMin[0]! <= bMax[0]! &&
  aMax[0]! >= bMin[0]! &&
  aMin[1]! <= bMax[1]! &&
  aMax[1]! >= bMin[1]! &&
  aMin[2]! <= bMax[2]! &&
  aMax[2]! >= bMin[2]!;

/** Validates the closed `.world.json` `ambience` section fail-closed. */
export const checkWorldAmbience = (ambience: unknown): void => {
  if (ambience === undefined) return;
  const rec = checkWireRecord(
    ambience,
    WORLD_AMBIENCE_WIRE,
    'ambience',
    true,
    WORLD_AMBIENCE_WIRES,
  );
  const encRecs = rec.enclosures as readonly Record<string, unknown>[];
  checkAmbienceEnclosures(encRecs);
  const usedPresets = new Set<string>();
  (rec.emitters as readonly Record<string, unknown>[]).forEach((emitter, i) => {
    const label = `ambience.emitters[${i}]`;
    const enc = emitter.enclosure;
    if (!isWireWhole(enc, -1) || Number(enc) >= encRecs.length) {
      failWorldWire(`${label}.enclosure must be -1 or a valid enclosure index`);
    }
    checkAmbienceGeometry(emitter, label);
    usedPresets.add(String(emitter.preset));
  });
  const beds = rec.beds as readonly Record<string, unknown>[];
  beds.forEach((bed, bi) => {
    const label = `ambience.beds[${bi}]`;
    const bMin = bed.min as readonly number[];
    const bMax = bed.max as readonly number[];
    checkOrderedBox(bMin, bMax, label);
    const planes = bed.clipPlanes as readonly unknown[];
    if (planes.length > 6 || !planes.every(isBedClipPlane)) {
      failWorldWire(
        `${label}.clipPlanes must contain at most 6 finite planes with nonzero normals`,
      );
    }
    for (let ei = 0; ei < encRecs.length; ei += 1) {
      if (
        boxesOverlap3d(
          bMin,
          bMax,
          encRecs[ei]!.min as readonly number[],
          encRecs[ei]!.max as readonly number[],
        )
      ) {
        failWorldWire(`${label} overlaps indoor ambience.enclosures[${ei}]`);
      }
    }
    usedPresets.add(String(bed.preset));
  });
  const presets = rec.presets as Readonly<Record<string, Record<string, unknown>>>;
  for (const [key, preset] of Object.entries(presets)) {
    if (!usedPresets.has(key)) failWorldWire('ambience.presets unknown field ' + key);
    (preset.layers as readonly Record<string, unknown>[]).forEach((layer, i) =>
      checkAmbienceLayerSemantics(layer, `ambience.presets.${key}.layers[${i}]`),
    );
  }
  for (const id of usedPresets) {
    if (!Object.hasOwn(presets, id)) {
      failWorldWire(`ambience.presets is missing used preset "${id}"`);
    }
  }
};
