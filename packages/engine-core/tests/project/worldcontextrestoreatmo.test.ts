import { contextRestore } from '../support/contextrestore';
import { registerTest } from '../support/pending';

/** A night world that keeps its atmosphere through the loss and gives the same picture. */
registerTest(contextRestore({ id: 'enabled_lit', night: true, detach: false, compare: true }));
