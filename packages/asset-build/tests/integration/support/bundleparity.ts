import assert from 'node:assert/strict';
import { compileNodeBundle } from '@ashfox/asset-build';
import { makeWorldSnapshot, PARALLEL_JOBS, sha256 } from './worldparallel';

export const assertBundleParity = async (
  name: string,
  source: string,
  extraModels: readonly string[],
) => {
  const snapshot = makeWorldSnapshot(name, source, extraModels);
  const prevJobs = process.env.ASHFOX_JOBS;
  try {
    process.env.ASHFOX_JOBS = '1';
    const seqNode = await compileNodeBundle(snapshot, 'parity-test', undefined, { noCache: true });
    process.env.ASHFOX_JOBS = PARALLEL_JOBS;
    const parNode = await compileNodeBundle(snapshot, 'parity-test', undefined, { noCache: true });
    assert.equal(parNode.artifacts.length, seqNode.artifacts.length, 'node artifact count');
    for (let i = 0; i < seqNode.artifacts.length; i += 1) {
      const sa = seqNode.artifacts[i]!;
      const pa = parNode.artifacts[i]!;
      assert.equal(pa.path, sa.path);
      assert.equal(sha256(pa.bytes), sha256(sa.bytes), `node artifact ${sa.path} sha256`);
    }
    assert.equal(parNode.bundleHash, seqNode.bundleHash, 'node bundleHash parity');
    return parNode.artifacts;
  } finally {
    if (prevJobs === undefined) delete process.env.ASHFOX_JOBS;
    else process.env.ASHFOX_JOBS = prevJobs;
  }
};
