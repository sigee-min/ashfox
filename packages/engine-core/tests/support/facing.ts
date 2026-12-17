import type { InteriorPropSpec } from '../../src/compiler/structure/contract';
import { boxProfile } from './interior';

export const socketModel = (
  schema: 'std.sit' | 'std.station',
  width = 1,
  depth = 1,
  access: NonNullable<InteriorPropSpec['profile']>['access'] = [],
) => ({
  asset_alias: schema,
  material: 'wood' as const,
  profile: {
    ...boxProfile(width, 1, depth),
    bounds: { min: [-width / 2, 0, -depth / 2] as const, max: [width / 2, 1, depth / 2] as const },
    footprint: [[-width / 2, -depth / 2, width / 2, depth / 2] as const],
    access,
    id: schema,
    sockets: [
      {
        schema,
        id: 'use',
        space: '3d' as const,
        position: [0, 8, 0] as const,
        normal: [0, 0, -1] as const,
        rotation: [0, 0, 0] as const,
        props: { height_offset: 0.5, station_kind: 'work' },
      },
    ],
  },
});
