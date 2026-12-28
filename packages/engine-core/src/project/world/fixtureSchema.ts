import type { RegisteredSchema } from '@ashfox/internal-contracts';
import {
  T_ASSET,
  T_BOOL,
  num,
  T_COLOR,
  T_NUM,
  T_POS,
  T_TAG,
  flag,
  lst,
  modSchema,
  opt,
  rec,
  req,
} from '../program/syntax/schemaDsl';

const mod = { mod: 'dressing', name: 'Sample' } as const;

export const fixtureSchemas = {
  fixture_appearance: modSchema(
    'fixture_appearance',
    'Light selection and halo',
    'weight = 1; halo = true;',
    {
      weight: req(num(Number.MIN_VALUE, Number.MAX_VALUE), 'Positive finite selection weight.'),
      halo: req(T_BOOL, 'Allow a halo around the emitter.'),
    },
    mod,
  ),
  fixture_roles: modSchema(
    'fixture_roles',
    'Building lamps and unbound model sockets',
    'enclosed = indoor; outside = porch; socket = { colors = [#ffd28a]; radius = 10; intensity = 1.1; fixture = porch; };',
    {
      enclosed: req(T_TAG, 'Appearance of an enclosed lamp.'),
      outside: req(T_TAG, 'Appearance of a lamp in open air.'),
      socket: req(rec('fixture_light'), 'Light for a model socket without a fixture binding.'),
    },
    mod,
  ),
  fixture_light: modSchema(
    'fixture_light',
    'Lamp origin in metres and output',
    'colors = [#ffdd99]; radius = 8; intensity = 20; height = 2; fixture = accent;',
    {
      colors: req(lst(T_COLOR, 16), 'Palette per placement.'),
      radius: req(T_POS, 'Falloff radius.'),
      intensity: req(T_POS, 'Light output.'),
      height: opt(T_POS, 'Height above the base.'),
      reach: opt(T_NUM, 'Reach along the forward axis.'),
      fixture: req(T_TAG, 'Fixture appearance design.'),
      shadow: flag('Cast shadows.'),
    },
    mod,
  ),
  world_fixture: modSchema(
    'world_fixture',
    'Fixture model and its light',
    'asset = street_lamp; light = { colors = [#ffdd99]; radius = 8; intensity = 20; height = 2; fixture = accent; };',
    {
      asset: req(T_ASSET, 'Placed model.'),
      light: opt(rec('fixture_light'), 'Point light.'),
    },
    mod,
  ),
} as const satisfies Record<string, RegisteredSchema>;
