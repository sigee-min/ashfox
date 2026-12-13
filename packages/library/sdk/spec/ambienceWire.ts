/**
 * Closed wire schema validator for the `.world.json` `ambience` section (Layer 1 SSOT).
 *
 * Inlined ahead of `worldManifest.ts` in generated SDK bundles so `readWorldManifest`
 * validates `manifest.ambience` fail-closed across every engine.
 */

import {
  AMBIENCE_ACOUSTIC_SPACES,
  AMBIENCE_EMITTER_SHAPES,
  AMBIENCE_PRESET_IDS,
  AMBIENCE_REVERB_SPACES,
  ambienceWeatherRegion,
} from './ambience.ts';
import { AMBIENT_RAIN_CONDITION } from './ambient.ts';
import { isWireWhole, wireOptional, wireRequired, type WireTable } from './wire.ts';
import { checkWireRecord, failWorldWire } from './worldWire.ts';

export const AMBIENCE_RAIN_REGION = ambienceWeatherRegion(AMBIENT_RAIN_CONDITION);

const WORLD_AMBIENCE_WIRE = {
  emitters: wireRequired('list'),
  enclosures: wireRequired('list'),
  beds: wireRequired('list'),
  presets: wireRequired('record'),
  reverb: wireOptional('record'),
} as const satisfies WireTable;

const WORLD_AMBIENCE_EMITTER_WIRE = {
  preset: wireRequired('enum', AMBIENCE_PRESET_IDS),
  shape: wireRequired('enum', AMBIENCE_EMITTER_SHAPES),
  position: wireOptional('vec3'),
  min: wireOptional('vec3'),
  max: wireOptional('vec3'),
  points: wireOptional('list'),
  gainScale: wireRequired('positive'),
  seed: wireRequired('text'),
  stageMask: wireRequired('count'),
  enclosure: wireRequired('finite'),
} as const satisfies WireTable;

const WORLD_AMBIENCE_ENCLOSURE_WIRE = {
  id: wireRequired('text'),
  min: wireRequired('vec3'),
  max: wireRequired('vec3'),
  space: wireRequired('enum', AMBIENCE_ACOUSTIC_SPACES),
  openness: wireRequired('nonneg'),
  adjacent: wireRequired('list'),
} as const satisfies WireTable;

const WORLD_AMBIENCE_BED_WIRE = {
  preset: wireRequired('enum', AMBIENCE_PRESET_IDS),
  region: wireRequired('text'),
  min: wireRequired('vec3'),
  max: wireRequired('vec3'),
  clipPlanes: wireRequired('list'),
  gainScale: wireRequired('positive'),
  stageMask: wireRequired('count'),
  seed: wireRequired('text'),
} as const satisfies WireTable;

const WORLD_AMBIENCE_PRESET_WIRE = {
  layers: wireRequired('list'),
} as const satisfies WireTable;

const WORLD_AMBIENCE_LAYER_WIRE = {
  sound: wireRequired('text'),
  gain: wireRequired('positive'),
  innerRadius: wireRequired('positive'),
  outerRadius: wireRequired('positive'),
  stageMask: wireRequired('count'),
  rainCoupling: wireRequired('nonneg'),
  windCoupling: wireRequired('nonneg'),
  intervalS: wireOptional('list'),
} as const satisfies WireTable;

const WORLD_AMBIENCE_PRESETS_WIRE = Object.fromEntries(
  AMBIENCE_PRESET_IDS.map((id) => [id, wireOptional('record')]),
) satisfies WireTable;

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
  AmbiencePresets: WORLD_AMBIENCE_PRESETS_WIRE,
  AmbienceReverb: WORLD_AMBIENCE_REVERB_WIRE,
} as const;

const checkOrderedBox = (min: readonly number[], max: readonly number[], label: string): void => {
  if (min[0]! > max[0]! || min[1]! > max[1]! || min[2]! > max[2]!) {
    failWorldWire(`${label} min must not exceed max`);
  }
};

const isVec3Point = (v: unknown): boolean =>
  Array.isArray(v) && v.length === 3 && v.every((n) => typeof n === 'number' && Number.isFinite(n));

const checkAmbienceEnclosure = (raw: unknown, index: number, total: number): void => {
  const label = `ambience.enclosures[${index}]`;
  const rec = checkWireRecord(raw, WORLD_AMBIENCE_ENCLOSURE_WIRE, label, true);
  checkOrderedBox(rec.min as readonly number[], rec.max as readonly number[], label);
  if (Number(rec.openness) > 1) failWorldWire(`${label}.openness must be in 0..1`);
  const adj = rec.adjacent as readonly unknown[];
  const seen = new Set<number>();
  for (let i = 0; i < adj.length; i += 1) {
    const target = adj[i];
    if (!isWireWhole(target, 0) || Number(target) >= total || Number(target) === index) {
      failWorldWire(`${label}.adjacent[${i}] is not a valid neighbour index`);
    }
    const targetIndex = Number(target);
    if (seen.has(targetIndex)) failWorldWire(`${label}.adjacent[${i}] is duplicated`);
    seen.add(targetIndex);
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

const checkAmbienceEmitter = (
  raw: unknown,
  index: number,
  enclosureCount: number,
  usedPresets: Set<string>,
): void => {
  const label = `ambience.emitters[${index}]`;
  const rec = checkWireRecord(raw, WORLD_AMBIENCE_EMITTER_WIRE, label, true);
  if (Number(rec.stageMask) > 15) failWorldWire(`${label}.stageMask must be in 1..15`);
  const enc = rec.enclosure;
  if (!isWireWhole(enc, -1) || (enc as number) >= enclosureCount) {
    failWorldWire(`${label}.enclosure must be -1 or a valid enclosure index`);
  }
  checkAmbienceGeometry(rec, label);
  usedPresets.add(String(rec.preset));
};

const isBedClipPlane = (plane: unknown): boolean =>
  Array.isArray(plane) &&
  plane.length === 4 &&
  plane.every((n) => typeof n === 'number' && Number.isFinite(n)) &&
  (plane[0] !== 0 || plane[1] !== 0 || plane[2] !== 0);

const checkAmbienceBed = (raw: unknown, index: number, usedPresets: Set<string>): void => {
  const label = `ambience.beds[${index}]`;
  const rec = checkWireRecord(raw, WORLD_AMBIENCE_BED_WIRE, label, true);
  if (Number(rec.stageMask) > 15) failWorldWire(`${label}.stageMask must be in 1..15`);
  checkOrderedBox(rec.min as readonly number[], rec.max as readonly number[], label);
  const planes = rec.clipPlanes as readonly unknown[];
  if (planes.length > 6 || !planes.every(isBedClipPlane)) {
    failWorldWire(`${label}.clipPlanes must contain at most 6 finite planes with nonzero normals`);
  }
  usedPresets.add(String(rec.preset));
};

const checkAmbienceLayer = (raw: unknown, label: string): void => {
  const rec = checkWireRecord(raw, WORLD_AMBIENCE_LAYER_WIRE, label, true);
  if (Number(rec.gain) > 1) failWorldWire(`${label}.gain must be in (0, 1]`);
  if (Number(rec.innerRadius) >= Number(rec.outerRadius)) {
    failWorldWire(`${label}.innerRadius must be less than outerRadius`);
  }
  if (Number(rec.stageMask) > 15) failWorldWire(`${label}.stageMask must be in 1..15`);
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

const checkAmbiencePresets = (raw: unknown, usedPresets: ReadonlySet<string>): void => {
  const presets = checkWireRecord(raw, WORLD_AMBIENCE_PRESETS_WIRE, 'ambience.presets', true);
  for (const key of Object.keys(presets)) {
    const preset = checkWireRecord(
      presets[key],
      WORLD_AMBIENCE_PRESET_WIRE,
      `ambience.presets.${key}`,
      true,
    );
    const layers = preset.layers as readonly unknown[];
    if (layers.length === 0) failWorldWire(`ambience.presets.${key}.layers must not be empty`);
    layers.forEach((layer, i) => checkAmbienceLayer(layer, `ambience.presets.${key}.layers[${i}]`));
  }
  for (const id of usedPresets) {
    if (!(id in presets)) failWorldWire(`ambience.presets is missing used preset "${id}"`);
  }
};

const checkAmbienceReverb = (raw: unknown): void => {
  if (raw === undefined) return;
  checkWireRecord(raw, WORLD_AMBIENCE_REVERB_WIRE, 'ambience.reverb', true);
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

const checkEnclosureSymmetry = (enclosures: readonly Record<string, unknown>[]): void => {
  for (let i = 0; i < enclosures.length; i += 1) {
    for (const j of enclosures[i]!.adjacent as readonly number[]) {
      const rev = enclosures[j]!.adjacent as readonly number[];
      if (!rev.includes(i)) {
        failWorldWire(`ambience.enclosures[${i}].adjacent references ${j} asymmetrically`);
      }
    }
  }
};

const checkBedEnclosureDisjoint = (
  beds: readonly Record<string, unknown>[],
  enclosures: readonly Record<string, unknown>[],
): void => {
  for (let bi = 0; bi < beds.length; bi += 1) {
    const bMin = beds[bi]!.min as readonly number[];
    const bMax = beds[bi]!.max as readonly number[];
    for (let ei = 0; ei < enclosures.length; ei += 1) {
      const eMin = enclosures[ei]!.min as readonly number[];
      const eMax = enclosures[ei]!.max as readonly number[];
      if (boxesOverlap3d(bMin, bMax, eMin, eMax)) {
        failWorldWire(`ambience.beds[${bi}] overlaps indoor ambience.enclosures[${ei}]`);
      }
    }
  }
};

/** Validates the closed `.world.json` `ambience` section fail-closed. */
export const checkWorldAmbience = (ambience: unknown): void => {
  if (ambience === undefined) return;
  const rec = checkWireRecord(ambience, WORLD_AMBIENCE_WIRE, 'ambience', true);
  const enclosures = rec.enclosures as readonly unknown[];
  enclosures.forEach((enc, i) => checkAmbienceEnclosure(enc, i, enclosures.length));
  const encRecs = enclosures as readonly Record<string, unknown>[];
  checkEnclosureSymmetry(encRecs);
  const usedPresets = new Set<string>();
  (rec.emitters as readonly unknown[]).forEach((e, i) =>
    checkAmbienceEmitter(e, i, enclosures.length, usedPresets),
  );
  const beds = rec.beds as readonly unknown[];
  beds.forEach((b, i) => checkAmbienceBed(b, i, usedPresets));
  checkBedEnclosureDisjoint(beds as readonly Record<string, unknown>[], encRecs);
  checkAmbiencePresets(rec.presets, usedPresets);
  checkAmbienceReverb(rec.reverb);
};
