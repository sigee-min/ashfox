'use strict';
import { runObservationParity } from './support/configuration';

void runObservationParity('ashfox-config-observe-caller-', [
  {
    name: 'caller-only',
    ws: undefined,
    caller: { world: { floraDensity: 0 }, water: { flowSpeed: 2.5 } },
    views: ['default'],
    buildArgs: ['--set', 'world.floraDensity=0', '--set', 'water.flowSpeed=2.5'],
    flowSpeed: 2.5,
    bare: true,
  },
]);
