import assert from 'node:assert/strict';
import { compileNodeBundle } from '@ashfox/asset-build';
import { parseGlbContainer } from '@ashfox/engine-core';
import type { GltfDocument } from '../../../../packages/engine-core/src/export/targets/gltf/contract';
import {
  makeWorldSnapshot,
  MULTI_CHUNK_WORLD,
  PARALLEL_JOBS,
  sha256,
} from './support/worldparallel';

// Subject: the parallel asset-build pool (node bundle sequential vs parallel parity).
// CLI test workers default to ASHFOX_JOBS=1, so this file sets the parallel job count explicitly.
process.env.ASHFOX_JOBS = PARALLEL_JOBS;

const SEDAN_COUNT = 48;
const SEDAN_POIS = Array.from(
  { length: SEDAN_COUNT },
  (_, i) =>
    `  poi sedan_${i} { asset = parked_sedan; at = (${4 + (i % 8) * 5}, ${4 + Math.floor(i / 8) * 5}); }`,
).join('\n');

const WORLD_WITH_SEDAN = `ashfox 1
world sedan_vale {
  import "../structures/civil/bridge_arch.ashfox" as bridge_arch;
  import "../structures/civil/bridge_timber.ashfox" as bridge_timber;
  terrain { size = 128u; chunk_size = 64u; seed = 9; }
  region isle { landform = island; at = (0, 0); radius = 50; elevation = 32; climate = temperate; }
${SEDAN_POIS}
}`;

const assertBundleParity = async (name: string, source: string): Promise<void> => {
  const snapshot = makeWorldSnapshot(name, source);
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
    if (source === WORLD_WITH_SEDAN) {
      const hasSedanGroup = parNode.artifacts.some((artifact) => {
        if (!artifact.path.endsWith('.glb')) return false;
        const doc = parseGlbContainer<GltfDocument>(artifact.bytes)?.gltf;
        const sedan = doc?.nodes?.find((node) => node.name === 'inst_parked_sedan');
        const translations = sedan?.extensions?.EXT_mesh_gpu_instancing?.attributes.TRANSLATION;
        return translations !== undefined && doc?.accessors?.[translations]?.count === SEDAN_COUNT;
      });
      assert.ok(hasSedanGroup, 'parallel parity fixture exports all 48 sedans as one group');
    }
  } finally {
    if (prevJobs === undefined) delete process.env.ASHFOX_JOBS;
    else process.env.ASHFOX_JOBS = prevJobs;
  }
};

assertBundleParity('parallel_vale', MULTI_CHUNK_WORLD)
  .then(() => assertBundleParity('sedan_vale', WORLD_WITH_SEDAN))
  .then(() => {
    console.log('worldparallel node bundle parity tests ok');
  })
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
