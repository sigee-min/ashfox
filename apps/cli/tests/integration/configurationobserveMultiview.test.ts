'use strict';
import { runObservationParity } from './support/configuration';

// World observation settings parity: conflict-multiview and same-process reset to defaults.
void runObservationParity('ashfox-config-observe-multiview-', [
  {
    name: 'conflict-multiview',
    ws: { world: { floraDensity: 0, aoStrength: 0 }, water: { flowSpeed: 2.5 } },
    caller: { world: { floraDensity: 1 }, water: { flowSpeed: 0 } },
    views: ['default', 'alt', 'map'],
    buildArgs: ['--set', 'world.floraDensity=1', '--set', 'water.flowSpeed=0'],
    expected: { hasFlora: true, aoStrength: 0, flowSpeed: 0 },
  },
  {
    name: 'no-overrides-after',
    ws: undefined,
    caller: undefined,
    views: ['default'],
    buildArgs: [],
    expected: { hasFlora: true, aoStrength: 0.65, flowSpeed: 1 },
  },
]);
