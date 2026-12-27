import type { RegisteredSchema } from '@ashfox/internal-contracts';
import { T_ASSET, T_BOOL, def, int, modSchema, num, opt, req } from '../program/syntax/schemaDsl';

const flightClearance = opt(
  { kind: 'expression' } as const,
  'Present only for a flyer: height above the highest obstacle on its way, a positive length in b or m.',
);

export const actorSchemas = {
  vehicle: modSchema(
    'vehicle',
    'Flying vehicle',
    'model = vehicle_body; speed = 5; flight_clearance = 4b;',
    {
      model: req(T_ASSET, 'Model reference.'),
      speed: req(num(0.01, 100), 'Metres per second.'),
      flight_clearance: req(
        flightClearance.type,
        'Height above obstacles in b or m. Vehicles fly.',
      ),
    },
  ),
  animal: modSchema('animal', 'Animal', 'model = grazer; dwell = 6; speed = 1;', {
    model: req(T_ASSET, 'Animated model.'),
    dwell: opt(int(1, 256), 'Feeding time in seconds for a ground animal.'),
    speed: req(num(0.01, 50), 'Metres per second.'),
    daylight: opt(T_BOOL, 'Hide a ground animal at night.'),
    flight_clearance: flightClearance,
  }),
  resident: modSchema('resident', 'NPC', 'model = worker; speed = 1;', {
    model: req(T_ASSET, 'Model reference.'),
    speed: def(num(0.01, 50), 1.2, 'Metres per second.'),
    flight_clearance: flightClearance,
  }),
} as const satisfies Record<string, RegisteredSchema>;
