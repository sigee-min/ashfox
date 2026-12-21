/** Canonical diurnal order shared by world state, look anchors and ambient masks. */
export const WORLD_TIME_STAGES = ['dawn', 'noon', 'golden_hour', 'night'] as const;
export type WorldTimeStage = (typeof WORLD_TIME_STAGES)[number];

/** Resolved non-anchor haze and city glow, independent of the atmosphere profile ID. */
export interface WorldStagePolicy {
  readonly urbanStageLighting: boolean;
}

export const isWorldTimeStage = (value: unknown): value is WorldTimeStage =>
  WORLD_TIME_STAGES.some((stage) => stage === value);

export function windowNightLevel(stage: string | undefined): number {
  if (stage === WORLD_TIME_STAGES[3]) return 1;
  if (stage === WORLD_TIME_STAGES[2]) return 0.25;
  if (stage === WORLD_TIME_STAGES[0]) return 0.2;
  return 0;
}
