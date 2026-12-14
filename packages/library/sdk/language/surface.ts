import type { RegisteredSchema } from '@ashfox/internal-contracts';
const flag = (doc: string) =>
  ({ type: { kind: 'bool' }, optional: true, default: false, doc }) as const;
export const surfaceFlags = {
  id: 'surface_flags',
  kinds: ['module'],
  since: 1,
  doc: 'Surface behaviour independent of texture array order.',
  example:
    'ashfox 1 module example { export design stone : surface_flags { wet = true; snow = true; } }',
  fields: {
    wet: flag('Accept rain.'),
    snow: flag('Accept snow.'),
    triplanar: flag('Project on three axes.'),
    natural: flag('Forms ground contact edges.'),
    architecture: flag('Built surface.'),
    foliage: flag('Plant surface.'),
    water: flag('Water surface.'),
  },
} as const satisfies RegisteredSchema;
