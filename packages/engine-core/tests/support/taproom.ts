import { diningSeats } from '../support/facing';
import { socketModel } from '../support/facing';
import { boxProfile } from '../support/interior';
import type { InteriorRoomInput } from '../../src/compiler/structure/interior/contract';
export const makeTavernRoom = (organic = 0.75, stainedGlass?: string): InteriorRoomInput => ({
  room_id: 'taproom',
  kind: 'tavern',
  style_dna: { arch: 'rustic', furn: 'rustic', mood: 'warm_hearth', organic },
  architecture: {
    floor_pattern: 'plank',
    baseboard: 'stone_plinth',
    wainscot: 'paneled',
    molding: 'timber_cornice',
    ceiling: 'open_truss',
  },
  bounds_from: [0, 0, 0],
  bounds_to: [9, 5, 9],
  openings: [
    { id: 'main_door', kind: 'door', wall: 'south', from: [4, 1, 9], to: [5, 2, 9], hinge: 'left' },
    {
      id: 'north_win',
      kind: 'window',
      wall: 'north',
      from: [3, 2, 0],
      to: [5, 3, 0],
      ...(stainedGlass ? { stained_glass_color: stainedGlass } : {}),
    },
    { id: 'south_win', kind: 'window', wall: 'south', from: [1, 2, 9], to: [2, 3, 9] },
  ],
  volumes: [
    {
      kind: 'platform',
      id: 'bard_stage',
      on: 'north',
      size: [4, 2],
      height_16: 4,
      edge_plan: { step: 'south', rail: 'south' },
      railing: 'timber',
    },
    { kind: 'mezzanine', id: 'loft', on: 'west', depth: 2, railing: 'timber' },
    {
      kind: 'alcove',
      id: 'hearth_niche',
      alcove_kind: 'fireplace',
      wall: 'east',
      at_u: 4,
      width_b: 2,
      height_b: 3,
    },
  ],
  props: [
    {
      id: 'hearth',
      asset_alias: 'fire',
      material: 'stone',
      profile: { ...boxProfile(2, 37 / 16), access: ['north'] },
      against: 'wall',
      at: [8, 1, 4],
      facing: 'west',
    },
    ...diningSeats(
      {
        id: 'dining_1',
        ...socketModel('std.station', 3, 1),
        at: [4, 1, 4],
        size: [3, 1],
        facing: 'north',
      },
      4,
    ),
    {
      id: 'dining_1',
      ...socketModel('std.station', 3, 1),
      at: [4, 1, 4],
      facing: 'north',
      size: [3, 1],
    },
    {
      id: 'bar_counter',
      asset_alias: 'bar',
      profile: {
        ...boxProfile(2, 14 / 16, 2),
        footprint: [
          [0, 0, 2, 1],
          [0, 1, 1, 2],
        ],
      },
      at: [7, 1, 7],
      facing: 'west',
    },
    {
      id: 'display_1',
      asset_alias: 'unit',
      material: 'wood' as const,
      profile: { ...boxProfile(1, 1.5), access: ['north'] as const },
      at: [1.5, 1, 2],
      facing: 'east',
    },
  ],
  stories: [
    {
      id: 'meal_1',
      kind: 'tavern_meal',
      on_target: 'dining_1',
      surface_y_16: 32,
      center_xz_16: [72, 72],
      facing: 'north',
      facing_source: 'inherited',
    },
  ],
  seed: 404,
});
