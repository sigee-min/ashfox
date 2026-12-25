'use strict';
import { runObservationParity } from './support/configuration';

// World observation settings parity: same-process reset to defaults.
void runObservationParity(
  'ashfox-config-observe-reset-',
  [
    {
      name: 'no-overrides-after',
      ws: undefined,
      caller: undefined,
      views: ['default'],
      buildArgs: [],
      flowSpeed: 1,
      bare: false,
    },
  ],
  {
    ws: { world: { floraDensity: 0 }, water: { flowSpeed: 2.5 } },
    caller: { world: { floraDensity: 1 }, water: { flowSpeed: 0 } },
    views: ['default', 'alt', 'map'],
  },
);
