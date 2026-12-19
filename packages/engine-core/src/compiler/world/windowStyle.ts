import { WORLD_TIME_STAGES, type WorldTimeStage } from '../../../../library/sdk/spec/timeStages';
import type { Vec3 } from '../../model/identity';
import type { SettlementTheme, WindowTone, WindowStyle } from './contract';

type Design = SettlementTheme['windowStyle'];

const GROUND_FLOOR_MAX_OFFSET = 4;

const palette = (lights: Design['upper'], lit: number) => {
  const tones: WindowTone[] = [];
  const total = lights.reduce((sum, row) => sum + row.weight, 0);
  let remaining = total;
  for (const { weight, tone } of lights) {
    remaining -= weight;
    while (tones.length < lit - Math.round((lit * remaining) / total)) tones.push(tone);
  }
  return tones;
};

export const resolveWindowStyle = (
  { grid, frame, glass, lit_share, upper, ground }: Design,
  stage: WorldTimeStage,
): WindowStyle => {
  const lit = Math.round(
    100 * (lit_share[((WORLD_TIME_STAGES.indexOf(stage) + 1) * 6) % 24] ?? lit_share[0]!),
  );
  return { grid, frame, glass, upper: palette(upper, lit), ground: palette(ground, lit) };
};

/** Classifies a world-space box by lower Y relative to its owning pad and hashes its midpoint. */
export const windowToneForBox = (
  style: WindowStyle | undefined,
  a: Vec3,
  b: Vec3,
  padElevation: number,
): WindowTone => {
  if (!style) return 'amber';
  const cx = Math.floor(((a[0] + b[0]) * 0.5) / 3);
  const cy = Math.floor(((a[1] + b[1]) * 0.5) / 3);
  const cz = Math.floor(((a[2] + b[2]) * 0.5) / 3);
  let h = (Math.imul(cx, 374761393) + Math.imul(cy, 668265263) + Math.imul(cz, 2147483647)) | 0;
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  const bucket = ((h ^ (h >>> 16)) >>> 0) % 100;
  const tones =
    Math.min(a[1], b[1]) - padElevation <= GROUND_FLOOR_MAX_OFFSET ? style.ground : style.upper;
  return tones[bucket - 100 + tones.length] ?? 'unlit';
};
