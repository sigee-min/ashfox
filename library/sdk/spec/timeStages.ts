import { AMBIENT_STAGE_BITS } from './ambient.ts';

type AmbientStage = keyof typeof AMBIENT_STAGE_BITS;
const AMBIENT_ONLY_STAGES = ['day', 'dusk', 'all'] as const satisfies readonly AmbientStage[];
export type WorldTimeStage = Exclude<AmbientStage, (typeof AMBIENT_ONLY_STAGES)[number]>;

/** Ambient mask bits define wire order. Composite masks and aliases are ambient-only. */
export const WORLD_TIME_STAGES = Object.freeze(
  (Object.keys(AMBIENT_STAGE_BITS) as AmbientStage[])
    .filter(
      (stage): stage is WorldTimeStage => !AMBIENT_ONLY_STAGES.some((alias) => alias === stage),
    )
    .sort((a, b) => AMBIENT_STAGE_BITS[a] - AMBIENT_STAGE_BITS[b]),
);

export const isWorldTimeStage = (value: unknown): value is WorldTimeStage =>
  WORLD_TIME_STAGES.some((stage) => stage === value);
