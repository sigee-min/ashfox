import { registerTest } from '../support/pending';
import { inParts } from '../../../sdk/tests/support/regionalparts';

registerTest(inParts(-1).then(() => inParts(1)));
