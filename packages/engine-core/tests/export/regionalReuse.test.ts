import assert from 'node:assert/strict';
import { publishRegional } from '../../../asset-build/src/bundle/regional/publish';
import * as delivery from '../../src/export/targets/gltf/world/regional';
import { registerTest } from '../support/pending';
import { virtualLibraryLogicalPath } from '../../src/project/stdlib/resolve';
import {
  COMPACT,
  COMPACT_KIT,
  deliveryWorld,
  readIndex,
} from '../../../sdk/tests/support/regionaldelivery';
import { workspace } from '../support/regionalbuild';
import { withDelivery } from '../support/regionalfaces';

registerTest(
  withDelivery(async (root) => {
    // The same fireplace is installed in the hall and available for new placements.
    const placeable = [virtualLibraryLogicalPath('std/asset/furniture/fireplace')];
    const { world } = deliveryWorld(COMPACT, COMPACT_KIT);
    const shared = await publishRegional(root, delivery.writeRegional({ ...world, placeable }));
    const { archetypes } = readIndex(shared.directory).header;
    assert.equal(archetypes.filter(({ id }) => id === 'fireplace').length, 1);
  }).then(() => workspace('reuse')),
);
