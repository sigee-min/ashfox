import assert from 'node:assert/strict';
import { publishRegional } from '../../../asset-build/src/bundle/regional/publish';
import * as spec from '../../../library/sdk/spec/regionalIndex';
import * as delivery from '../../src/export/targets/gltf/world/regional';
import { registerTest } from '../support/pending';
import {
  BANDED,
  deliveryWorld,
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
    const kept = checkDelivery(swapped.directory, reordered);
    const finestTile = [...kept.values()].find((tile) => tile.level === 0)!;
    const parent = [...kept.values()].find(
      (tile) => tile.level === 1 && tile.wayEdgeErrorBlocks === -1,
    );
    assert.ok(parent, 'the mixed street grid must retain its children');
    for (const [tile, error] of [
      [finestTile, 1],
      [parent, 3],
      [parent, -2],
    ] as const) {
      const line = JSON.stringify({ ...tile, wayEdgeErrorBlocks: error });
      assert.throws(() => spec.readRegionalLine(line), /way edge error/);
    }
    const limit = spec.REGIONAL_PACK_BYTES;
    for (const [bytes, offset, failure] of [
      [limit, limit - 1, null],
      [limit + 1, limit, RegExp(`oversized regional pack: ${finestTile.pack.path}`)],
      [limit, limit, /ray runs past its pack/],
    ] as const) {
      const pack = { ...finestTile.pack, bytes };
      const mesh = { ...finestTile.sections.mesh!, offset: 0, length: offset };
      const ray = { ...mesh, offset, length: 1 };
      const tile = { ...finestTile, pack, sections: { mesh, ray } };
      const read = () => spec.readRegionalLine(JSON.stringify(tile));
      if (failure) assert.throws(read, failure);
      else assert.deepEqual(read(), { tile });
    }
  }),
);
