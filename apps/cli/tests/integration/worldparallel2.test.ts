import { assertBundleParity } from './support/bundleparity';
import { MULTI_CHUNK_WORLD } from './support/worldparallel';

assertBundleParity('parallel_vale', MULTI_CHUNK_WORLD).catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
