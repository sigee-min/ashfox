import { livestockEntries } from '../../../../packages/engine-core/tests/support/livestock';
import { assertBundleParity } from './support/bundleparity';
import { MULTI_CHUNK_WORLD } from './support/worldparallel';

assertBundleParity(
  'parallel_vale',
  MULTI_CHUNK_WORLD,
  livestockEntries.map(({ name }) => name),
).catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
