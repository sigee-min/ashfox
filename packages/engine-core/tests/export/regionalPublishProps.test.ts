import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { publishRegional } from '../../../asset-build/src/bundle/regional/publish';
import * as spec from '../../../library/sdk/spec/regionalIndex';
import { DEFAULT_ASHFOX_SETTINGS } from '../../src/settings';
import * as delivery from '../../src/export/targets/gltf/world/regional';
import { withDelivery } from '../support/regionalfaces';
import { registerTest } from '../support/pending';
import { built, deliveryWorld, NEAR } from '../support/regionaldelivery';

registerTest(
  withDelivery(async (root) => {
    const { input, world } = deliveryWorld(NEAR);
    const first = await publishRegional(root, delivery.writeRegional(world));
    // The order in which a structure names its models does not reach the index.
    const turned = { structure: { ...built, props: [...built.props].reverse() } };
    const reversed = delivery.writeRegional({
      ...world,
      archetypeOf: async (id) => (id === 'kit.hall' ? turned : world.archetypeOf(id)),
    });
    assert.equal((await publishRegional(root, reversed)).generation, first.generation);
    // Stated block settings reach the ground array, which the header names before any tile.
    const groundOf = async (blocks: typeof DEFAULT_ASHFOX_SETTINGS.blocks) => {
      const outputs = delivery.writeRegional({ ...world, input: { ...input, blocks } });
      for await (const { kind, bytes } of outputs)
        if (kind === 'index') return JSON.parse(new TextDecoder().decode(bytes)).arrays.terrain;
    };
    const few = { ...DEFAULT_ASHFOX_SETTINGS.blocks, maxColors: 3 };
    const index = readFileSync(join(first.directory, spec.REGIONAL_INDEX_FILE), 'utf8');
    const { terrain } = spec.readRegionalIndex(index).header.arrays;
    assert.notDeepEqual((await groundOf(few)).base, terrain.base);
  }),
);
