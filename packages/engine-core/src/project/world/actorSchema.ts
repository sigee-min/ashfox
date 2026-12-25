import type { RegisteredSchema } from '@ashfox/internal-contracts';
import { WORLD_TIME_STAGES } from '../../../../library/sdk/spec/timeStages';
import {
  T_ASSET,
  T_COLOR,
  T_RATIO,
  T_TAG,
  def,
  enm,
  flag,
  int,
  lst,
  modSchema,
  num,
  opt,
  rec,
  req,
} from '../program/syntax/schemaDsl';

const count1 = int(1, 256);
const flightClearance = opt(
  { kind: 'expression' } as const,
  'Present only for a flyer: height above the highest obstacle on its way, a positive length in b or m.',
);

export const actorSchemas = {
  vehicle: modSchema(
    'vehicle',
    'Car',
    'model = vehicle_body; kind = shuttle; lane = drive; speed = 5; colors = [#335577];',
    {
      model: req(T_ASSET, 'Model reference.'),
      kind: req(T_TAG, 'Vehicle class.'),
      lane: req(T_TAG, 'Permitted road strip use.'),
      speed: req(num(0.01, 100), 'Metres per second.'),
      increment: def(num(0, 10), 0, 'Speed step across three successive lanes.'),
      colors: req(lst(T_COLOR, 64), 'Paint cycle.'),
      share: def(count1, 1, 'Consecutive slots in the lane cycle.'),
      flight_clearance: flightClearance,
    },
  ),
  animal: modSchema(
    'animal',
    'Herd',
    'model = grazer; habitat = pasture; herd = 3; dwell = 6; speed = 1;',
    {
      model: req(T_ASSET, 'Animated model.'),
      habitat: req(T_TAG, 'Yard class or crop.'),
      feed: def(T_TAG, 'graze', 'Feeding animation clip.'),
      scale: def(num(0.01, 100), 1, 'Model scale.'),
      herd: req(count1, 'Animals per group.'),
      dwell: req(count1, 'Minimum feeding time in seconds.'),
      speed: req(num(0.01, 50), 'Walking metres per second.'),
      daylight: flag('Active only during daylight.'),
      share: def(T_RATIO, 1, 'Fraction of matching sites.'),
      flight_clearance: flightClearance,
    },
  ),
  activity_period: modSchema('activity_period', 'Hours', 'from = 6h; to = 14h; activity = mine;', {
    from: req(int(0, 23, 'hour'), 'First active hour.'),
    to: req(int(0, 24, 'hour'), 'Exclusive end hour.'),
    activity: req(T_TAG, 'Activity offered by the destination.'),
  }),
  resident: modSchema('resident', 'NPC', 'model = worker; trade = mason; yard = cottage;', {
    model: req(T_ASSET, 'Model reference.'),
    speed: def(num(0.01, 50), 1.2, 'Walking metres per second.'),
    carry: def(enm(['none', 'night', 'dusk']), 'none', 'Handheld light timing.'),
    trade: opt(T_TAG, 'Occupation.'),
    tags: def(lst(T_TAG, 32), [] as const, 'Occupational tags.'),
    corridor: opt(lst(enm(WORLD_TIME_STAGES), 4, 1), 'Active stages on boulevard sidewalks.'),
    schedule: def(lst(rec('activity_period'), 24, 1), [] as const, 'Daily destinations.'),
    yard: opt(T_TAG, 'Home yard class.'),
    route: def(enm(['household', 'patrol', 'commute']), 'household', 'Daily route.'),
    work: def(lst(T_TAG, 32), [] as const, 'Work fixtures in order.'),
    fields: flag('Visit nearby fields.'),
    host: flag('Stay at the gathering place.'),
    share: def(num(0.000001, 1), 1, 'Relative model weight.'),
    flight_clearance: flightClearance,
  }),
} as const satisfies Record<string, RegisteredSchema>;
