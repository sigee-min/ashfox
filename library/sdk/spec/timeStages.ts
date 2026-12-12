/** Diurnal order is the wire bit order for world time, ambient masks and look anchors. */
export const WORLD_TIME_STAGES = Object.freeze(['dawn', 'noon', 'golden_hour', 'night'] as const);
export type WorldTimeStage = (typeof WORLD_TIME_STAGES)[number];

export const isWorldTimeStage = (value: unknown): value is WorldTimeStage =>
  WORLD_TIME_STAGES.some((stage) => stage === value);
