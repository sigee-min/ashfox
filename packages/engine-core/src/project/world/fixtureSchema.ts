import type { RegisteredSchema } from '@ashfox/internal-contracts';
import {
  T_ASSET,
  T_COLOR,
  T_NUM,
  T_POS,
  T_TAG,
  T_VEC2,
  def,
  enm,
  flag,
  lst,
  modSchema,
  opt,
  rec,
  req,
} from '../program/syntax/schemaDsl';

const mod = { mod: 'dressing', name: 'Sample' } as const;

export const fixtureSchemas = {
  fixture_light: modSchema(
    'fixture_light',
    'Lamp origin in metres and output',
    'colors = [#ffdd99]; radius = 8; intensity = 20; height = 2; fixture = accent;',
    {
      colors: req(lst(T_COLOR, 16), 'Palette per placement.'),
      radius: req(T_POS, 'Falloff radius.'),
      intensity: req(T_POS, 'Light output.'),
      height: req(T_POS, 'Height above the base.'),
      reach: def(T_NUM, 0, 'Reach along the forward axis.'),
      fixture: req(T_TAG, 'Registered light fixture.'),
      shadow: flag('Cast shadows.'),
    },
    mod,
  ),
  fixture_stop: modSchema(
    'fixture_stop',
    'Prop activity',
    'groups = [rest]; activity = sit; dwell = 20; sides = [front];',
    {
      groups: req(
        lst(enm(['water', 'notices', 'shopping', 'rest', 'morning', 'midday']), 6),
        'Destination groups.',
      ),
      activity: req(T_TAG, 'Activity at this stop.'),
      dwell: req(T_POS, 'Duration in seconds.'),
      sides: req(lst(enm(['front', 'left', 'right', 'back']), 4), 'Access sides.'),
      outward: flag('Face away from the prop.'),
    },
    mod,
  ),
  world_fixture: modSchema(
    'world_fixture',
    'Placement rules',
    'asset = bench; role = seat; half = (0.7, 0.35);',
    {
      pole: opt(enm(['emitter', 'signal']), 'Spacing class for pole fixtures.'),
      paints: opt(lst(T_TAG, 64), 'Compatible model variants for deterministic paint selection.'),
      asset: req(T_ASSET, 'Placed model or variant.'),
      role: req(T_TAG, 'Dressing role.'),
      half: req(T_VEC2, 'Planning half extents in metres.'),
      solid: opt(T_POS, 'Walker obstruction height.'),
      mount: opt(T_VEC2, 'Vertical mount interval in metres.'),
      hangs: flag('Requires support above ground.'),
      underfoot: flag('Does not block walkers.'),
      modern: flag('Usable in modern streets.'),
      crown: flag('Blocks tree crowns.'),
      glow: flag('Emits local glow.'),
      light: opt(rec('fixture_light'), 'Point light.'),
      stop: opt(rec('fixture_stop'), 'Resident stop.'),
    },
    mod,
  ),
} as const satisfies Record<string, RegisteredSchema>;
