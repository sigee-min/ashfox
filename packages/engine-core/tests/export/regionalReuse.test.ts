import assert from 'node:assert/strict';
import { publishRegional } from '../../../asset-build/src/bundle/regional/publish';
import * as delivery from '../../src/export/targets/gltf/world/regional';
import { registerTest } from '../support/pending';
import { built, cube, deliveryWorld, NEAR } from '../support/regionaldelivery';
import { insides, withDelivery } from '../support/regionalfaces';

registerTest(
  withDelivery(async (root) => {
    // A model that the world places anyway is not stored a second time for the hall.
    const archetypeOf = async (id: string) => (id === 'kit.post' ? cube(1) : { structure: built });
    const near = deliveryWorld(NEAR).world;
    const placed = delivery.writeRegional({ ...near, archetypeOf });
    const shared = await publishRegional(root, placed);
    const reused = insides(shared.directory).some(({ id }) => id === 'kit.post');
    assert.ok(reused, 'the placed model is stored twice');
  }),
);
