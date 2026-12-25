'use strict';
import { runObservationParity } from './support/configuration';

// World observation settings parity: workspace.
void runObservationParity('ashfox-config-observe-', [
  {
    name: 'workspace',
    ws: { world: { floraDensity: 0 }, water: { flowSpeed: 2.5 } },
    caller: undefined,
    views: ['default'],
    buildArgs: [],
    flowSpeed: 2.5,
    bare: true,
  },
]);
