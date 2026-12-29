import assert from 'node:assert/strict';
import { publishRegional } from '../../../asset-build/src/bundle/regional/publish';
import * as delivery from '../../src/export/targets/gltf/world/regional';
import { registerTest } from '../support/pending';
import {
  BANDED,
  deliveryWorld,
  hosted,
  resolveScene,
  WORLD,
} from '../../../sdk/tests/support/regionaldelivery';
import { checkDelivery, withDelivery } from '../support/regionalfaces';

registerTest(
  withDelivery(async (root) => {
    const { plan, input, scene, world } = deliveryWorld(WORLD, BANDED);
    // Another order of the bodies gives other indices and the same water.
    const reordered = { ...plan, waterKinds: [...plan.waterKinds].reverse() };
    const other = resolveScene(input, reordered);
    assert.notDeepEqual(other.file.water, scene.file.water);
    const swapped = await publishRegional(
      root,
      delivery.writeRegional({ ...world, plan: reordered, scene: other }),
    );
    checkDelivery(swapped.directory, reordered);
    await hosted(root, true);
  }),
);
