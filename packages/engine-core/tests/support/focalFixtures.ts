import { socketModel } from '../support/facing';
import type {
  InteriorPropSpec,
  InteriorRoomInput,
} from '../../src/compiler/structure/interior/contract';
import { boxProfile } from '../support/interior';
export const focalSeat: InteriorPropSpec = {
  id: 'seat',
  ...socketModel('std.sit', 2, 1),
  group_id: 'pair',
  at: [4, 1, 4],
  facing: 'north',
};
export const focalTable: InteriorPropSpec = {
  id: 'table',
  ...socketModel('std.station', 1, 1),
  group_id: 'pair',
  at: [4, 1, 2],
  facing: 'north',
};
export const focalBlocker: InteriorPropSpec = {
  id: 'cabinet',
  asset_alias: 'unit',
  material: 'wood' as const,
  profile: { ...boxProfile(1, 1.5), access: [] as const },
  size: [1, 1],
  at: [4, 1, 3],
  facing: 'north',
};
export const focalPartition: InteriorRoomInput['volumes'] = [
  {
    kind: 'partition',
    id: 'screen',
    style: 'screen',
    axis: 'x',
    at_pos: 3,
    span_from: 4,
    span_to: 4,
    doorway_at: 4,
    doorway_width: 0,
  },
];
