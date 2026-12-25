import { contextRestore } from '../support/contextrestore';
import { registerTest } from '../support/pending';

/** A night world whose atmosphere is switched off while the context is away. */
registerTest(contextRestore({ id: 'disabled_lit', night: true, detach: true, compare: false }));
