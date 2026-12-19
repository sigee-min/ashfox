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
  emitters: wireRequired('list'),
  enclosures: wireRequired('list'),
  beds: wireRequired('list'),
  presets: wireRequired('record'),
  reverb: wireOptional('record'),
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
  preset: wireRequired('text'),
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
  if (min[0]! > max[0]! || min[1]! > max[1]! || min[2]! > max[2]!)
    failWorldWire(`${label} min must not exceed max`);
};

const checkStageMask = (value: unknown, label: string): void => {
  if (Number(value) > 15) failWorldWire(`${label}.stageMask must be in 1..15`);
};

const isVec3Point = (v: unknown): boolean =>
  Array.isArray(v) && v.length === 3 && v.every((n) => typeof n === 'number' && Number.isFinite(n));

const isBedClipPlane = (plane: unknown): boolean =>
  Array.isArray(plane) &&
  plane.length === 4 &&
  plane.every((n) => typeof n === 'number' && Number.isFinite(n)) &&
  (plane[0] !== 0 || plane[1] !== 0 || plane[2] !== 0);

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
  const rec = checkWireRecord(ambience, WORLD_AMBIENCE_WIRE, 'ambience', true);
  const enclosures = rec.enclosures as readonly Record<string, unknown>[];
  for (let i = 0; i < enclosures.length; i += 1) {
    const label = `ambience.enclosures[${i}]`;
    const enc = checkWireRecord(enclosures[i], WORLD_AMBIENCE_ENCLOSURE_WIRE, label, true);
    checkOrderedBox(enc.min as readonly number[], enc.max as readonly number[], label);
    if (Number(enc.openness) > 1) failWorldWire(`${label}.openness must be in 0..1`);
    const adj = enc.adjacent as readonly unknown[];
    const seen = new Set<number>();
    for (let j = 0; j < adj.length; j += 1) {
      const target = adj[j];
      if (!isWireWhole(target, 0) || Number(target) >= enclosures.length || Number(target) === i)
        failWorldWire(`${label}.adjacent[${j}] is not a valid neighbour index`);
      const targetIndex = Number(target);
      if (seen.has(targetIndex)) failWorldWire(`${label}.adjacent[${j}] is duplicated`);
      seen.add(targetIndex);
    }
  }
  for (let i = 0; i < enclosures.length; i += 1) {
    for (const j of enclosures[i]!.adjacent as readonly number[]) {
      if (!(enclosures[j]!.adjacent as readonly number[]).includes(i))
        failWorldWire(`ambience.enclosures[${i}].adjacent references ${j} asymmetrically`);
    }
  }
  const usedPresets = new Set<string>();
  const emitters = rec.emitters as readonly unknown[];
  for (let i = 0; i < emitters.length; i += 1) {
    const label = `ambience.emitters[${i}]`;
    const em = checkWireRecord(emitters[i], WORLD_AMBIENCE_EMITTER_WIRE, label, true);
    checkStageMask(em.stageMask, label);
    const enc = em.enclosure;
    if (!isWireWhole(enc, -1) || (enc as number) >= enclosures.length)
      failWorldWire(`${label}.enclosure must be -1 or a valid enclosure index`);
    if (em.shape === 'point') {
      if (!('position' in em) || 'min' in em || 'max' in em || 'points' in em)
        failWorldWire(`${label} point shape requires only position`);
    } else if (em.shape === 'box') {
      if ('position' in em || 'points' in em || !('min' in em) || !('max' in em))
        failWorldWire(`${label} box shape requires only min and max`);
      checkOrderedBox(em.min as readonly number[], em.max as readonly number[], label);
    } else {
      if ('position' in em || 'min' in em || 'max' in em || !Array.isArray(em.points))
        failWorldWire(`${label} polyline shape requires only points`);
      const pts = em.points as readonly unknown[];
      if (pts.length < 2 || !pts.every(isVec3Point))
        failWorldWire(`${label}.points must contain at least 2 finite vec3 points`);
    }
    usedPresets.add(String(em.preset));
  }
  const beds = rec.beds as readonly Record<string, unknown>[];
  for (let i = 0; i < beds.length; i += 1) {
    const label = `ambience.beds[${i}]`;
    const bed = checkWireRecord(beds[i], WORLD_AMBIENCE_BED_WIRE, label, true);
    checkStageMask(bed.stageMask, label);
    checkOrderedBox(bed.min as readonly number[], bed.max as readonly number[], label);
    const planes = bed.clipPlanes as readonly unknown[];
    if (planes.length > 6 || !planes.every(isBedClipPlane))
      failWorldWire(
        `${label}.clipPlanes must contain at most 6 finite planes with nonzero normals`,
      );
    usedPresets.add(String(bed.preset));
  }
  for (let bi = 0; bi < beds.length; bi += 1) {
    const bMin = beds[bi]!.min as readonly number[];
    const bMax = beds[bi]!.max as readonly number[];
    for (let ei = 0; ei < enclosures.length; ei += 1) {
      if (
        boxesOverlap3d(
          bMin,
          bMax,
          enclosures[ei]!.min as readonly number[],
          enclosures[ei]!.max as readonly number[],
        )
      )
        failWorldWire(`ambience.beds[${bi}] overlaps indoor ambience.enclosures[${ei}]`);
    }
  }
  const presets = rec.presets as Record<string, unknown>;
  for (const key of Object.keys(presets)) {
    if (!usedPresets.has(key)) failWorldWire('ambience.presets unknown field ' + key);
    const preset = checkWireRecord(
      presets[key],
      WORLD_AMBIENCE_PRESET_WIRE,
      `ambience.presets.${key}`,
      true,
    );
    const layers = preset.layers as readonly unknown[];
    if (layers.length === 0) failWorldWire(`ambience.presets.${key}.layers must not be empty`);
    for (let i = 0; i < layers.length; i += 1) {
      const label = `ambience.presets.${key}.layers[${i}]`;
      const layer = checkWireRecord(layers[i], WORLD_AMBIENCE_LAYER_WIRE, label, true);
      if (Number(layer.gain) > 1) failWorldWire(`${label}.gain must be in (0, 1]`);
      if (Number(layer.innerRadius) >= Number(layer.outerRadius))
        failWorldWire(`${label}.innerRadius must be less than outerRadius`);
      checkStageMask(layer.stageMask, label);
      if ('intervalS' in layer) {
        const iv = layer.intervalS as readonly unknown[];
        if (
          iv.length !== 2 ||
          typeof iv[0] !== 'number' ||
          typeof iv[1] !== 'number' ||
          !Number.isFinite(iv[0]) ||
          !Number.isFinite(iv[1]) ||
          iv[0] <= 0 ||
          iv[0] >= iv[1]
        )
          failWorldWire(`${label}.intervalS must be [minS, maxS] with 0 < minS < maxS`);
      }
    }
  }
  for (const id of usedPresets) {
    if (!Object.hasOwn(presets, id))
      failWorldWire(`ambience.presets is missing used preset "${id}"`);
  }
  if (rec.reverb !== undefined)
    checkWireRecord(rec.reverb, WORLD_AMBIENCE_REVERB_WIRE, 'ambience.reverb', true);
};
