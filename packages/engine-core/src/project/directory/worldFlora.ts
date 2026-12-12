import profiles from '../../../../library/sdk/spec/worldFlora.json';

export type FloraCellId = keyof typeof profiles;

/** Declaration order determines the atlas slot for each standard sprite. */
export const FLORA_CELL_IDS = Object.freeze(Object.keys(profiles) as FloraCellId[]);

export const WORLD_FLORA_SOURCES = Object.freeze(
  FLORA_CELL_IDS.map(
    (id) => ({ id, profile: profiles[id], path: `assets/sprites/flora/${id}.ashfox` }) as const,
  ),
);
