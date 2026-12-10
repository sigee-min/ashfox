export const WORLD_ENCOUNTER_TIMES = ['day', 'night', 'any'] as const;
export type WorldEncounterTime = (typeof WORLD_ENCOUNTER_TIMES)[number];

export interface WorldEncounterEntrySpec {
  readonly model: string;
  readonly weight: number;
  readonly countMin: number;
  readonly countMax: number;
  readonly time: WorldEncounterTime;
  readonly crowd?: number;
}

export interface WorldEncounterSpec {
  readonly cooldown: number;
  readonly maxActive: number;
  readonly entries: readonly WorldEncounterEntrySpec[];
}

export interface WorldZoneBounds {
  readonly minX: number;
  readonly minZ: number;
  readonly maxX: number;
  readonly maxZ: number;
  readonly centerX: number;
  readonly centerZ: number;
  readonly radius: number;
}

export interface WorldZoneSpec {
  readonly name: string;
  readonly kind: string;
  readonly bounds: WorldZoneBounds;
  readonly danger: number;
  readonly patrolRoutes: readonly (readonly (readonly [number, number])[])[];
  readonly encounter?: WorldEncounterSpec;
}
