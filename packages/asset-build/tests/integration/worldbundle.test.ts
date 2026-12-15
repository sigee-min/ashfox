import assert from 'node:assert/strict';
import { MULTI_CHUNK_WORLD } from '../../../../packages/engine-core/tests/support/parallelVale';
import { livestockEntries } from '../../../../packages/engine-core/tests/support/livestock';
import { assertBundleParity } from './support/bundleparity';

assertBundleParity(
  'parallel_vale',
  MULTI_CHUNK_WORLD,
  livestockEntries.map(({ name }) => name),
)
  .then((artifacts) => {
    const chunks = artifacts.filter((artifact) => /c_\d+_\d+\.glb$/.test(artifact.path));
    assert.equal(chunks.length, 16);
  })
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
