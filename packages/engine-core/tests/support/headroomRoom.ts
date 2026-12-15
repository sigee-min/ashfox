import type { InteriorRoomInput } from '../../src/compiler/structure/interior/contract';
export const BASE_ROOM: InteriorRoomInput = {
  room_id: 'r',
  kind: 'hall',
  style_dna: { arch: 'rustic', furn: 'rustic', mood: 'warm_hearth', organic: 0 },
  architecture: { floor_pattern: 'plank', baseboard: 'none', wainscot: 'none', ceiling: 'flat' },
  bounds_from: [0, 0, 0],
  bounds_to: [10, 5, 10],
  openings: [
    { id: 'south', kind: 'door', wall: 'south', from: [5, 1, 10], to: [5, 2, 10] },
    { id: 'north', kind: 'door', wall: 'north', from: [8, 1, 0], to: [8, 2, 0] },
  ],
  volumes: [],
  stairs: [
    {
      id: 'st',
      style: 'straight',
      y_from: 0,
      y_to: 5,
      facing: 'east',
      exit_facing: 'east',
      step_cells: [
        [4, 1, 2],
        [5, 2, 2],
      ],
      entry_cells: [
        [3, 1, 2],
        [2, 1, 2],
      ],
      exit_cells: [[6, 6, 2]],
    },
  ],
  seed: 1,
};
