import assert from 'node:assert/strict';
import { publishRegional } from '../../../asset-build/src/bundle/regional/publish';
import * as delivery from '../../src/export/targets/gltf/world/regional';
import { registerTest } from '../support/pending';
import {
  access,
  BANDED,
  deliveryWorld,
  gridOf,
  hosted,
  scope,
  WORLD,
} from '../support/regionaldelivery';
import { checkDelivery, withDelivery } from '../support/regionalfaces';

registerTest(
  withDelivery(async (root) => {
    const { plan, input, scene, world } = deliveryWorld(WORLD, BANDED);
    // Another order of the bodies gives other indices and the same water.
    const reordered = { ...plan, waterKinds: [...plan.waterKinds].reverse() };
    const tools = { scope, read: access.read, gridOf };
    const other = delivery.resolveRegionalScene(input, reordered, tools);
    assert.notDeepEqual(other.file.water, scene.file.water);
    const outputs = delivery.writeRegional({
      ...world,
      plan: reordered,
      scene: other,
    });
    const swapped = await publishRegional(root, outputs);
    checkDelivery(swapped.directory, reordered);
    await hosted(root, true);
  }),
);
