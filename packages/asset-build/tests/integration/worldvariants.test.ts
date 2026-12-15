import {
  SMALL_WORLD,
  WORLD_ENTRY,
} from '../../../../packages/engine-core/tests/support/parallelVale';
import assert from 'node:assert/strict';
import { parseWorldSource } from '@ashfox/engine-core';
import { worldNpcFile } from '@ashfox/engine-core/exports/nonWorld';
import { createWorldNpcCompiler } from '../../../../packages/asset-build/src/node/worldImports';
import { makeWorldSnapshot } from './support/worldparallel';

const world = (id: string) => ({
  source: parseWorldSource(
    SMALL_WORLD.replace(
      'tiny_isle {',
      `${id} {
    import "../models/props/parked.ashfox" as parked;`,
    ),
    WORLD_ENTRY,
  ),
});

async function run() {
  const snapshot = makeWorldSnapshot('tiny_isle', SMALL_WORLD, ['urban_taxi']);
  const taxi = snapshot.files.find((file) => file.path.endsWith('/urban_taxi.ashfox'));
  assert.ok(taxi);
  // Keep the expanded variants under the inline declaration limit while retaining
  // the imported marker geometry and its surface patterns.
  const source = taxi.source
    .replace(
      'model urban_taxi {',
      `model parked {
    variant sedan {}
    variant van {}`,
    )
    .replaceAll(/pattern (gradient|border) {[^}]*}/g, '');
  const sources = {
    sourcePath: WORLD_ENTRY,
    workspace: snapshot.config,
    files: [...snapshot.files, { path: 'assets/models/props/parked.ashfox', source }],
  };
  const sedan = { id: 'parked_sedan', clips: [], scale: 1 };
  const van = { id: 'parked_van', clips: [], scale: 1 };
  const compile = createWorldNpcCompiler();
  const first = await compile(world('first'), [sedan], sources);
  const second = await compile(world('second'), [van], sources);
  assert.deepEqual(
    first.map((f) => f.path),
    [worldNpcFile(sedan.id, 'glb')],
  );
  assert.deepEqual(
    second.map((f) => f.path),
    [worldNpcFile(van.id, 'glb')],
  );
  for (const file of [...first, ...second]) {
    assert.equal(Buffer.from(file.bytes.subarray(0, 4)).toString('ascii'), 'glTF');
  }
  assert.notDeepEqual(first[0]!.bytes, second[0]!.bytes);
  const isolatedVan = await createWorldNpcCompiler()(world('isolated'), [van], sources);
  assert.deepEqual(second, isolatedVan);
  const both = await createWorldNpcCompiler()(world('both'), [van, sedan, sedan], sources);
  assert.deepEqual(both, [...first, ...isolatedVan]);
  await assert.rejects(
    compile(world('missing'), [sedan, { ...sedan, id: 'urban_taxi' }], sources),
    {
      code: 'source.import',
      message: /urban_taxi/,
    },
  );
}

run().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
