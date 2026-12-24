import { contextRestore } from '../support/contextrestore';
import { registerTest } from '../support/pending';

/** A day world, whose lamp pool is idle, gives the same picture. */
registerTest(
  contextRestore({
    id: 'enabled_idle_pool',
    night: false,
    detach: false,
    compare: true,
    rest: true,
  }),
);
