import type { RegisteredSchema } from '@ashfox/internal-contracts';
import {
  T_ASSET,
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
      fixture: req(T_TAG, 'Registered light fixture.'),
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
