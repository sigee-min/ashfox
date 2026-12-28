import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { publishRegional } from '../../../asset-build/src/bundle/regional/publish';
import * as spec from '../../../library/sdk/spec/regionalIndex';
import { regionalTile } from '../../src/compiler/world/regional';
import { encodeGlbContainer } from '../../src/export/targets/gltf/mesh/glb';
import * as delivery from '../../src/export/targets/gltf/world/regional';
import { withDelivery } from '../support/regionalfaces';
import { registerTest } from '../support/pending';
import { KIT, deliveryWorld, NEAR, poolOf } from '../support/regionaldelivery';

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
    const clipped = (ops: string) =>
      deliveryWorld(
        NEAR.replace(
          /; \}\s+zone core[^]*?preview/,
          `; ${ops}
      volume base { op = union; low = (-96b, -35b, -96b); high = (96b, 7b, 96b); } } preview`,
        ),
      );
    const reset = 'volume east { op = intersection; low = (65b, 50b, 0b); high = (66b, 52b, 1b); }';
    const cut = 'op = intersection; low = (-3b, 50b, 0b); high = (2b, 52b, 1b);';
    const { world: result } = clipped(`
      volume shelf { op = union; low = (-4b, 50b, 0b); high = (67b, 52b, 1b); }
      volume west { ${cut} } volume again { ${cut} } ${reset}
      volume restore { op = union; low = (-2b, 50b, 0b); high = (2b, 52b, 1b); noise = 2b; period = 1b; }`);
    // At seed 3 only the two eastern top cells fall below the noise threshold.
    const expected = clipped(`${reset}
      volume left { op = union; low = (-2b, 50b, 0b); high = (0b, 52b, 1b); }
      volume right { op = union; low = (0b, 50b, 0b); high = (2b, 51.5b, 1b); }`);
    for (const tx of [-1, 0, 1]) {
      const { solids, terrain } = regionalTile(result.plan, { tx, tz: 0 });
      solids.forEach((runs, i) => {
        const x = terrain.minX + i;
        assert.deepEqual(
          runs?.filter((r) => r.high > 14),
          i < terrain.tileBlocks && x >= -2 && x < 2 ? [{ low: 100, high: x < 0 ? 104 : 103 }] : [],
        );
      });
    }
    const control = await publishRegional(root, delivery.writeRegional(expected.world));
    const actual = await publishRegional(
      root,
      delivery.writeRegional({ ...result, poolOf: counted }),
    );
    assert.equal(actual.generation, control.generation);
    const flat = KIT.replace('relief = 10m', 'relief = 0m').replace(/landform bay [^}]+}/, '');
    const source = `terrain alpine { preset = k.coast; size = (16m, 16m);
      at = (0m, 24m, 0m); frame = world; priority = 0; weight = 3; transition = 6b;
      altitude = (20b, 32b); depth = (0b, 12b); climate = (0, 100); }`;
    const plain = NEAR.replace(/zone core[^]*?preview/, 'preview');
    const before = deliveryWorld(plain.replace('terrain ground', source + ' terrain ground'), flat);
    const after = deliveryWorld(plain.replace('preview', source + ' preview'), flat);
    for (const tx of [0, -1]) {
      const a = regionalTile(before.plan, { tx, tz: 0 });
      const b = regionalTile(after.plan, { tx, tz: 0 });
      assert.deepEqual(a.solids[tx === 0 ? 0 : 63], [
        { low: -18, high: 14 },
        { low: 40, high: 50 },
      ]);
      assert.deepEqual(a.solids[tx === 0 ? 5 : 58], [{ low: -18, high: 14 }]);
      assert.deepEqual(a.solids, b.solids);
      assert.deepEqual(a.columns, b.columns);
      assert.deepEqual(a.decorations, b.decorations);
    }
    const serial = await publishRegional(root, delivery.writeRegional(before.world));
    const parallel = await publishRegional(
      root,
      delivery.writeRegional({ ...after.world, poolOf: counted }),
    );
    assert.equal(serial.generation, parallel.generation);
  }),
);
