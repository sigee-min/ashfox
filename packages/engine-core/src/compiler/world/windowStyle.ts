import { WORLD_TIME_STAGES, type WorldTimeStage } from '../../../../library/sdk/spec/timeStages';
import type { SettlementTheme, WindowTone, WindowStyle } from './contract';

type Design = SettlementTheme['windowStyle'];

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

export const windowToneAt = (
  style: WindowStyle | undefined,
  worldX: number,
  worldY: number,
  worldZ: number,
  groundFloor: boolean,
): WindowTone => {
  if (!style) return 'amber';
  const cx = Math.floor(worldX / 3);
  const cy = Math.floor(worldY / 3);
  const cz = Math.floor(worldZ / 3);
  let h = (Math.imul(cx, 374761393) + Math.imul(cy, 668265263) + Math.imul(cz, 2147483647)) | 0;
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  const bucket = ((h ^ (h >>> 16)) >>> 0) % 100;
  const tones = groundFloor ? style.ground : style.upper;
  return tones[bucket - 100 + tones.length] ?? 'unlit';
};
