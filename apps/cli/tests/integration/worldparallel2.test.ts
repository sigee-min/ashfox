import assert from "node:assert/strict";
import { compileNodeBundle } from "@ashfox/asset-build";
import {
  makeWorldSnapshot,
  MULTI_CHUNK_WORLD,
  PARALLEL_JOBS,
  sha256,
} from "./support/worldparallel";

// Subject: the parallel asset-build pool (node bundle sequential vs parallel parity).
// CLI test workers default to ASHFOX_JOBS=1, so this file sets the parallel job count explicitly.
process.env.ASHFOX_JOBS = PARALLEL_JOBS;

const runTests = async (): Promise<void> => {
  const snapshot = makeWorldSnapshot("parallel_vale", MULTI_CHUNK_WORLD);
  const prevJobs = process.env.ASHFOX_JOBS;
  try {
    process.env.ASHFOX_JOBS = "1";
    const seqNode = await compileNodeBundle(
      snapshot,
      "parity-test",
      undefined,
      { noCache: true },
    );
    process.env.ASHFOX_JOBS = PARALLEL_JOBS;
    const parNode = await compileNodeBundle(
      snapshot,
      "parity-test",
      undefined,
      { noCache: true },
    );
    assert.equal(
      parNode.bundleHash,
      seqNode.bundleHash,
      "node bundleHash parity",
    );
    assert.equal(
      parNode.artifacts.length,
      seqNode.artifacts.length,
      "node artifact count",
    );
    for (let i = 0; i < seqNode.artifacts.length; i += 1) {
      const sa = seqNode.artifacts[i]!;
      const pa = parNode.artifacts[i]!;
      assert.equal(pa.path, sa.path);
      assert.equal(
        sha256(pa.bytes),
        sha256(sa.bytes),
        `node artifact ${sa.path} sha256`,
      );
    }
  } finally {
    if (prevJobs === undefined) delete process.env.ASHFOX_JOBS;
    else process.env.ASHFOX_JOBS = prevJobs;
  }
};

runTests()
  .then(() => {
    console.log("worldparallel node bundle parity tests ok");
  })
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
