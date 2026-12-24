import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { publishRegional } from '../../../asset-build/src/bundle/regional/publish';
import * as spec from '../../../library/sdk/spec/regionalIndex';
import * as regional from '../../src/compiler/world/regional';
import { encodeGlbContainer } from '../../src/export/targets/gltf/mesh/glb';
import { DEFAULT_ASHFOX_SETTINGS } from '../../src/settings';
import * as delivery from '../../src/export/targets/gltf/world/regional';
import * as wi from '../../src/project/world/intent';
import { registerTest } from '../support/pending';
import {
  hall,
  KIT,
  access,
  ground,
  load,
  post,
  gridOf,
  scope,
  built,
  poolOf,
  NEAR,
  deliveryWorld,
  placementsOf,
  ready,
} from '../support/regionaldelivery';

/** A publication of a regional world is atomic, and the same input gives the same bytes (#3720). */
const unread = encodeGlbContainer({}, new Uint8Array(0)).subarray(1);
const lose = (start: string) => (o: spec.RegionalOutput) =>
  o.kind === 'index' && Buffer.from(o.bytes).toString().startsWith(start) ? [] : [o];
const truncate = (o: spec.RegionalOutput) =>
  o.kind === 'file' && o.path === 'tiles/0_0_0.pack' ? [{ ...o, bytes: o.bytes.subarray(1) }] : [o];
type Fault = Partial<{ change: typeof truncate; diesAfter: number; cancelAfter: number }>;
const CASES: readonly (readonly [string, RegExp, Fault])[] = [
  ['a missing child', /0\/0\/0 is missing/, { change: lose('{"level":0,"x":0,"z":0') }],
  ['a truncated file', /bytes/, { change: truncate }],
  ['a killed worker', /worker died/, { diesAfter: 3 }],
  ['a cancel', /abort/i, { cancelAfter: 8 }],
];
/** Every name a world and its pack give, changed; strings keep their paths. */
const renamed = (text: string): string => {
  const names =
    /"[^"]*"|\b(w|k|ground|core|main|homes|lamps|gate|coast|bay|gravel|a|ink|grit|hall|post)\b/g;
  return text.replace(names, (match, name) => (name ? `${name}_x` : match));
};
/** What every tile draws, without the names its objects carry. */
const shapesOf = (directory: string) => {
  const text = readFileSync(join(directory, spec.REGIONAL_INDEX_FILE), 'utf8');
  return [...spec.readRegionalIndex(text).tiles.values()].map((tile) => {
    const placed = placementsOf(directory, tile).map(({ id, ...at }) => at);
    return [tile.pack.path, tile.sections.mesh?.sha256, tile.sections.height?.sha256, placed];
  });
};
const run = async (): Promise<void> => {
  await ready();
  const { input, plan, world } = deliveryWorld(NEAR);
  const root = mkdtempSync(join(tmpdir(), 'ashfox-publish-'));
  try {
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
    const mine = load('a/kit.ashfox', renamed(KIT)).pack!;
    const draftOf = wi.parseWorldIntent(renamed(NEAR), 'a/world.ashfox').draft!;
    const namedIntent = wi.resolveWorldIntent(draftOf, [mine.module]).intent!;
    const named = { ...input, intent: namedIntent, packs: [mine, load(ground).pack!] };
    const replanned = regional.planRegionalWorld(named);
    assert.ok(replanned.ok, JSON.stringify(replanned));
    const twin = await publishRegional(
      mkdtempSync(join(root, 'named-')),
      delivery.writeRegional({
        ...world,
        input: named,
        plan: replanned.plan,
        scene: delivery.resolveRegionalScene(named, replanned.plan, {
          scope,
          read: access.read,
          gridOf,
        }),
      }),
    );
    assert.notEqual(twin.generation, first.generation, 'nothing was renamed');
    assert.deepEqual(shapesOf(twin.directory), shapesOf(first.directory), 'a name shaped a tile');
    // The order in which a structure names its models does not reach the index.
    const turned = { structure: { ...built, props: [...built.props].reverse() } };
    const reversed = delivery.writeRegional({ ...world, archetypeOf: async () => turned });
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
    assert.notEqual((await groundOf(few)).base.sha256, terrain!.base.sha256);
    const counted = (given: delivery.RegionalContext) => poolOf(Infinity)(given);
    const fourWorkers = delivery.writeRegional({ ...world, poolOf: counted });
    const again = await publishRegional(root, fourWorkers);
    assert.equal(again.generation, first.generation, 'four workers wrote other bytes');
    assert.equal(again.written, 0, 'an unchanged file was written again');
    console.log('regional publication ok');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
};

registerTest(run());
