'use strict';
import { runObservationParity } from './support/configuration';

// World observation settings parity: workspace and caller-only.
void runObservationParity('ashfox-config-observe-', [
  {
    name: 'workspace',
    ws: { world: { floraDensity: 0, aoStrength: 0 }, water: { flowSpeed: 2.5 } },
    caller: undefined,
    views: ['default'],
    buildArgs: [],
    expected: { hasFlora: false, aoStrength: 0, flowSpeed: 2.5 },
  },
  {
    name: 'caller-only',
    ws: undefined,
    caller: { world: { floraDensity: 0, aoStrength: 0 }, water: { flowSpeed: 2.5 } },
    views: ['default'],
    buildArgs: [
      '--set',
      'world.floraDensity=0',
      '--set',
      'world.aoStrength=0',
      '--set',
      'water.flowSpeed=2.5',
    ],
    expected: { hasFlora: false, aoStrength: 0, flowSpeed: 2.5 },
  },
]);
