import assert from 'node:assert/strict';
import { publishRegional } from '../../../asset-build/src/bundle/regional/publish';
import * as compiler from '../../src/exports/regional';
import { registerTest } from '../support/pending';
import { BANDED, deliveryWorld, hosted, NEAR } from '../../../sdk/tests/support/regionaldelivery';
import { withDelivery } from '../support/regionalfaces';
import { inParts } from '../../../sdk/tests/support/regionalparts';

// Runtime edits read the tiles near the origin, so the near coverage holds all they ask.
const banded = async (root: string) => {
  const { world } = deliveryWorld(NEAR, BANDED);
  await publishRegional(root, compiler.writeRegional(world));
  await hosted(root, true);
};

registerTest(inParts(1).then(() => withDelivery(banded)));
