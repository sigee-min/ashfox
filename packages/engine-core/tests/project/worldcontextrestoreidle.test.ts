import { regionalRecovery } from '../../../sdk/tests/support/regionalrecovery';
import { regionalSimulation } from '../../../sdk/tests/support/regionalsimulation';
import { contextRestore } from '../support/contextrestore';
import { registerTest } from '../support/pending';

registerTest(
  regionalSimulation()
    .then(regionalRecovery)
    .then(() => contextRestore('day')),
);
