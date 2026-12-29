import assert from 'node:assert/strict';
import { publishRegional } from '../../../asset-build/src/bundle/regional/publish';
import * as spec from '../../../library/sdk/spec/regionalIndex';
import * as compiler from '../../src/exports/regional';
import { registerTest } from '../support/pending';
import { BANDED, deliveryWorld, WORLD } from '../support/regionaldelivery';
import { checkDelivery, withDelivery } from '../support/regionalfaces';
import { inParts } from '../support/regionalparts';

const wholeDelivery = withDelivery(async (root) => {
  const { plan, scene, world } = deliveryWorld(WORLD, BANDED);
  assert.deepEqual(scene.file.start.position, [48, 30, 60]);
  assert.deepEqual(scene.file.start.target, [0, 10, 0]);
  const first = await publishRegional(root, compiler.writeRegional(world));
  const { tiles: kept } = checkDelivery(first.directory, plan);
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
    [
      limit + 1,
      limit,
      {
        message: `Regional index: oversized regional pack: ${finestTile.pack.path}`,
      },
    ],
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
});

registerTest(inParts(1).then(() => wholeDelivery));
