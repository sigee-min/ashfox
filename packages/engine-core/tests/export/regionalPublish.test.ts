import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { publishRegional } from '../../../asset-build/src/bundle/regional/publish';
import * as spec from '../../../library/sdk/spec/regionalIndex';
import { encodeGlbContainer } from '../../src/export/targets/gltf/mesh/glb';
import * as delivery from '../../src/export/targets/gltf/world/regional';
import { withDelivery } from '../support/regionalfaces';
import { registerTest } from '../support/pending';
import { deliveryWorld, NEAR, poolOf } from '../support/regionaldelivery';

/** A publication of a regional world is atomic, and the same input gives the same bytes (#3720). */
const unread = encodeGlbContainer({}, new Uint8Array(0)).subarray(1);
const loseChild = (o: spec.RegionalOutput) => {
  if (o.kind !== 'index') return [o];
  const { level, x, z } = JSON.parse(Buffer.from(o.bytes).toString());
  return level === 0 && x === 0 && z === 0 ? [] : [o];
};
const truncate = (o: spec.RegionalOutput) =>
  o.kind === 'file' && o.path === 'tiles/0_0_0.pack' ? [{ ...o, bytes: o.bytes.subarray(1) }] : [o];
type Fault = Partial<{ change: typeof truncate; diesAfter: number; cancelAfter: number }>;
const CASES: readonly (readonly [string, RegExp, Fault])[] = [
  ['a missing child', /0\/0\/0 is missing/, { change: loseChild }],
  ['a truncated file', /bytes/, { change: truncate }],
  ['a killed worker', /worker died/, { diesAfter: 3 }],
  ['a cancel', /abort/i, { cancelAfter: 8 }],
];

registerTest(
  withDelivery(async (root) => {
    const { world } = deliveryWorld(NEAR);
    // A fault of the bytes is put into those of this publication: the writer does not run again.
    const written: spec.RegionalOutput[] = [];
    async function* kept() {
      for await (const output of delivery.writeRegional(world)) {
        written.push(output);
        yield output;
      }
    }
    const first = await publishRegional(root, kept());
    for (const [name, refused, { change, diesAfter, cancelAfter }] of CASES) {
      const cancel = new AbortController();
      async function* outputs() {
        if (change) {
          for (const output of written) yield* change(output);
          return;
        }
        const pool = diesAfter === undefined ? undefined : poolOf(diesAfter);
        let count = 0;
        const fault = { ...world, poolOf: pool, signal: cancel.signal };
        for await (const output of delivery.writeRegional(fault)) {
          if ((count += 1) === cancelAfter) cancel.abort();
          yield output;
        }
      }
      await assert.rejects(
        publishRegional(root, outputs(), { signal: cancel.signal }),
        refused,
        name,
      );
      const current = JSON.parse(readFileSync(join(root, 'current.json'), 'utf8'));
      assert.equal(current.generation, first.generation, `${name} moved the current generation`);
    }
    const files = [{ role: 'exterior.glb', bytes: unread }];
    const text = delivery.writeRegional({ ...world, archetypeOf: async () => ({ files }) });
    await assert.rejects(publishRegional(root, text), /"kit\.hall" has no exterior\.glb model/);
    const counted = (given: delivery.RegionalContext) => poolOf(Infinity)(given);
    const fourWorkers = delivery.writeRegional({ ...world, poolOf: counted });
    const again = await publishRegional(root, fourWorkers);
    assert.equal(again.generation, first.generation, 'four workers wrote other bytes');
    assert.equal(again.written, 0, 'an unchanged file was written again');
  }),
);
