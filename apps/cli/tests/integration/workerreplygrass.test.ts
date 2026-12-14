import assert from 'node:assert/strict';
import type { DirectoryFile } from '@ashfox/engine-core';
import { executeWorkerTask } from '../../../../packages/asset-build/src/node/workerTask';
import { materialPath, other, planWorld, source, withFloraRoot } from './support/florareply';
import { runReplyTest, targetFiles } from './support/workerreply';
import { assertWorldAtlasReplies, worldReplyTask } from './support/worldreply';

const floraPath = 'assets/sprites/flora/short_grass.ashfox';
const grass = {
  path: floraPath,
  source: source.replace('ry = 22px', 'ry = 18px'),
};

const assertInvalidation = (root: string, files: readonly DirectoryFile[], hash: string) => {
  const plan = (inputs: readonly DirectoryFile[]) => planWorld(root, inputs).closureHash;
  const baseline = plan(worldReplyTask().files);
  assert.notEqual(hash, baseline);
  assert.notEqual(
    plan(files.map((file) => (file.path === floraPath ? { path: floraPath, source } : file))),
    hash,
  );
  assert.notEqual(
    plan(
      files.map((file) =>
        file.path === materialPath
          ? { ...file, source: file.source.replace('#c8d6be', '#c8d6bf') }
          : file,
      ),
    ),
    hash,
  );
  assert.equal(plan([...files, other]), hash);
  assert.equal(
    plan([...files, { ...other, source: other.source.replace('ry = 22px', 'ry = 19px') }]),
    hash,
  );
  assert.throws(
    () => plan(files.filter((file) => file.path !== materialPath)),
    /std\/sprite\/tile\/flora/,
  );
  assert.equal(plan(worldReplyTask().files), baseline);
};

runReplyTest('worker custom flora atlas replies ok', (probe) =>
  withFloraRoot(async (root) => {
    const direct = worldReplyTask([grass]);
    const cold = planWorld(root, direct.files);
    assert.ok(cold.closurePaths.includes(floraPath));
    assert.ok(cold.closurePaths.includes(materialPath));
    const warm = planWorld(root, direct.files);
    assert.deepEqual(warm, cold);
    assertInvalidation(root, direct.files, cold.closureHash);
    const planned = {
      ...direct,
      configuration: warm.subConfigJson,
      files: warm.files,
    };
    assert.deepEqual(
      targetFiles(await executeWorkerTask(planned)),
      targetFiles(await executeWorkerTask(direct)),
    );
    await assertWorldAtlasReplies(probe, planned, [
      'flora_base',
      'terrain_base',
      'terrain_mr',
      'terrain_normal',
    ]);
  }),
);
