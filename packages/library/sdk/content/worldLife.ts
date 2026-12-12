/** Model and motion bindings shared by world compilation and runtime SDKs. */
export const WORLD_LIFE_CATALOG = {
  livestock: { poultry: 'chicken', largeGrazer: 'cow', smallGrazer: 'sheep' },
  flock: 'flock_bird',
  vehicles: { sedan: 'parked_sedan', taxi: 'urban_taxi', van: 'parked_van' },
  motions: {
    poultry: ['walk', 'peck'],
    grazing: ['walk', 'graze'],
    flight: ['glide', 'flap'],
  },
} as const;
