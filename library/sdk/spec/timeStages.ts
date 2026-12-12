/** Canonical diurnal order shared by world state, look anchors and ambient masks. */
export const WORLD_TIME_STAGES = ['dawn', 'noon', 'golden_hour', 'night'] as const;
export type WorldTimeStage = (typeof WORLD_TIME_STAGES)[number];

export const isWorldTimeStage = (value: unknown): value is WorldTimeStage =>
  WORLD_TIME_STAGES.some((stage) => stage === value);
