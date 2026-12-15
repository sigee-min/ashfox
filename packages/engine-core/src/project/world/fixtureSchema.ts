import type { FieldType, RegisteredSchema } from '@ashfox/internal-contracts';

const field = <const T extends FieldType>(type: T, doc: string) =>
  ({ type, optional: false, doc }) as const;
const positive = (doc: string) =>
  field({ kind: 'number', unit: 'none', min: Number.MIN_VALUE }, doc);
const flag = (doc: string) =>
  ({ type: { kind: 'bool' }, optional: true, default: false, doc }) as const;
const pair = { kind: 'vec2', unit: 'none' } as const;
const base = { kinds: ['module'], since: 1 } as const;
const example = (id: string, fields: string) =>
  'ashfox 1 module dressing { export design Sample : ' + id + ' { ' + fields + ' } }';

export const fixtureSchemas = {
  fixture_light: {
    ...base,
    id: 'fixture_light',
    doc: 'Local lamp head and light output in metres.',
    example: example(
      'fixture_light',
      'colors = [#ffdd99]; radius = 8; intensity = 20; height = 2; fixture = accent;',
    ),
    fields: {
      colors: field(
        { kind: 'list', of: { kind: 'color' }, maxItems: 16 },
        'Palette per placement.',
      ),
      radius: positive('Falloff radius.'),
      intensity: positive('Light output.'),
      height: positive('Height above the base.'),
      reach: {
        type: { kind: 'number', unit: 'none' },
        optional: true,
        default: 0,
        doc: 'Reach along the forward axis.',
      },
      fixture: field({ kind: 'tag' }, 'Registered light fixture.'),
      shadow: flag('Cast shadows.'),
    },
  },
  fixture_stop: {
    ...base,
    id: 'fixture_stop',
    doc: 'Resident activity at a prop.',
    example: example(
      'fixture_stop',
      'groups = [rest]; activity = sit; dwell = 20; sides = [front];',
    ),
    fields: {
      groups: field(
        {
          kind: 'list',
          of: {
            kind: 'enum',
            values: ['water', 'notices', 'shopping', 'rest', 'morning', 'midday'],
          },
          maxItems: 6,
        },
        'Destination groups.',
      ),
      activity: field({ kind: 'tag' }, 'Activity at this stop.'),
      dwell: positive('Duration in seconds.'),
      sides: field(
        {
          kind: 'list',
          of: { kind: 'enum', values: ['front', 'left', 'right', 'back'] },
          maxItems: 4,
        },
        'Access sides.',
      ),
      outward: flag('Face away from the prop.'),
    },
  },
  world_fixture: {
    ...base,
    id: 'world_fixture',
    doc: 'Dressing role and spacing, independent of mesh contact geometry.',
    example: example('world_fixture', 'asset = bench; role = seat; half = (0.7, 0.35);'),
    fields: {
      pole: {
        type: { kind: 'enum', values: ['emitter', 'signal'] },
        optional: true,
        doc: 'Spacing class for pole fixtures.',
      },
      paints: {
        type: { kind: 'list', of: { kind: 'tag' }, maxItems: 64 },
        optional: true,
        doc: 'Compatible model variants for deterministic paint selection.',
      },
      asset: field({ kind: 'asset' }, 'Placed model or variant.'),
      role: field({ kind: 'tag' }, 'Dressing role.'),
      half: field(pair, 'Planning half extents in metres.'),
      solid: { ...positive('Walker obstruction height.'), optional: true },
      mount: { type: pair, optional: true, doc: 'Vertical mount interval in metres.' },
      hangs: flag('Requires support above ground.'),
      underfoot: flag('Does not block walkers.'),
      modern: flag('Usable in modern streets.'),
      crown: flag('Blocks tree crowns.'),
      glow: flag('Emits local glow.'),
      light: {
        type: { kind: 'record', schema: 'fixture_light' },
        optional: true,
        doc: 'Point light.',
      },
      stop: {
        type: { kind: 'record', schema: 'fixture_stop' },
        optional: true,
        doc: 'Resident stop.',
      },
    },
  },
} as const satisfies Record<string, RegisteredSchema>;
