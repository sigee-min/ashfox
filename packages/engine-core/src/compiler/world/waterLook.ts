import {
type AshfoxSettingsOverride,
type AshfoxWaterSettings
} from '../../settings';
import type { ResolvedWater } from '../../../../../packages/library/sdk/spec/waterWire';
import { type WorldWaterOverrideSpec } from '../../project/world/contract';
import { type WaterPresetFields } from './waterLibrary';

const round4 = (v: number): number => Math.round(v * 10000) / 10000;

const scaleExtinction = (
  extinction: WaterPresetFields['extinctionPerMeter'],
  baseClarity: number,
  clarity: number | undefined,
): WaterPresetFields['extinctionPerMeter'] => {
  if (clarity === undefined || clarity === baseClarity) return extinction;
  const scale = (1.15 - clarity) / (1.15 - baseClarity);
  return [
    round4(extinction[0] * scale),
    round4(extinction[1] * scale),
    round4(extinction[2] * scale),
  ];
};

const WATER_SETTING_MAP: readonly (readonly [
  keyof AshfoxWaterSettings,
  keyof WorldWaterOverrideSpec & keyof ResolvedWater,
])[] = [
  ['clarity', 'clarity'],
  ['waveAmplitude', 'waveAmplitudeM'],
  ['refraction', 'refractionStrength'],
  ['foamStrength', 'foamStrength'],
  ['causticsStrength', 'causticStrength'],
];

/** One body with the settings an author states, except where its world wrote the field itself. */
export const applyBodyWaterSettings = (
  body: ResolvedWater,
  ov: NonNullable<AshfoxSettingsOverride['water']>,
  worldOv?: WorldWaterOverrideSpec,
  bodyOv?: WorldWaterOverrideSpec,
): ResolvedWater => {
  const isExplicit = (key: keyof WorldWaterOverrideSpec): boolean =>
    bodyOv?.[key] !== undefined || worldOv?.[key] !== undefined;
  const patch: { -readonly [K in keyof ResolvedWater]?: ResolvedWater[K] } = {};
  let changed = false;
  for (const [settingKey, bodyKey] of WATER_SETTING_MAP) {
    const val = ov[settingKey];
    if (val === undefined || isExplicit(bodyKey) || val === body[bodyKey]) continue;
    (patch as Record<string, number>)[bodyKey] = val;
    changed = true;
    if (bodyKey === 'clarity') {
      patch.extinctionPerMeter = scaleExtinction(body.extinctionPerMeter, body.clarity, val);
      patch.shoreExtinctionPerMeter = scaleExtinction(
        body.shoreExtinctionPerMeter,
        body.clarity,
        val,
      );
    }
  }
  for (const key of ['godRayStrength', 'underwaterClarity'] as const) {
    const val = ov[key];
    if (val !== undefined && val !== body[key]) {
      patch[key] = val;
      changed = true;
    }
  }
  return changed ? Object.freeze({ ...body, ...patch }) : body;
};

