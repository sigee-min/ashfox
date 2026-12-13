import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { buildStandaloneWorkspace, type DirectoryFile } from '@ashfox/engine-core';
import { planWorkspaceExecution } from '../../../../packages/asset-build/src/node/entryPlan';
import { executeWorkerTask } from '../../../../packages/asset-build/src/node/workerTask';
import { runReplyTest, targetFiles } from './support/workerreply';
import { assertWorldAtlasReplies, worldReplyTask } from './support/worldreply';

const floraPath = 'assets/sprites/flora/short_grass.ashfox';
const materialPath = 'library/std/sprite/tile/flora.ashfox';
const source = `ashfox 1
sprite short_grass {
  import "std/sprite/tile/flora" as flora;
  profile = item;
  canvas = (64px, 64px);
  ellipse leaf { cx = 31px; cy = 35px; rx = 14px; ry = 22px; material = flora.biome_leaf; shade { form = round; light = top_left; contrast = 2; } }
  outline rim { mode = sel_out; strength = 1; inner_rim = true; }
}`;
const grass = {
  path: floraPath,
  source: source.replace('ry = 22px', 'ry = 18px'),
};
const other = {
  path: 'assets/sprites/flora/other.ashfox',
  source: source.replace('short_grass', 'other'),
};

const planWorld = (root: string, files: readonly DirectoryFile[]) => {
  const entries = [{ name: 'reply_world', path: 'reply_world.ashfox' }];
  if (files.some((file) => file.path === other.path))
    entries.push({ name: 'other', path: other.path });
  const { configJson: configuration, directoryWorkspace: config } = buildStandaloneWorkspace({
    entries,
    filePaths: files.map((file) => file.path),
  });
  const plan = planWorkspaceExecution(
    {
      root,
      input: path.join(root, '.ashfoxworkspace'),
      hash: 'fixture',
      configuration,
      config,
      files,
    },
    { enabled: true, directory: root, fingerprint: 'flora' },
  );
  return plan.entries.find((entry) => entry.kind === 'world')!;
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

const catalog = {
  path: 'assets/sprites/flora/catalog.ashfox',
  source: 'ashfox 1\nmodule catalog { import "./frond.ashfox" as quartz_sedge; }',
};
const frond = {
  path: 'assets/sprites/flora/frond.ashfox',
  source: source.replace('short_grass', 'frond'),
};

const assertProjectCell = async (root: string) => {
  const direct = worldReplyTask([catalog, frond]);
  const cold = planWorld(root, direct.files);
  for (const path of [catalog.path, frond.path, materialPath])
    assert.ok(cold.closurePaths.includes(path));
  const warm = planWorld(root, direct.files);
  assert.deepEqual(warm, cold);
  const build = async (plan: typeof cold) =>
    targetFiles(
      await executeWorkerTask({ ...direct, configuration: plan.subConfigJson, files: plan.files }),
    );
  const expected = targetFiles(await executeWorkerTask(direct));
  assert.deepEqual(await build(cold), expected);
  assert.deepEqual(await build(warm), expected);
  const unrelated = planWorld(root, [...direct.files, other]);
  assert.equal(unrelated.closureHash, cold.closureHash);
  assert.ok(!unrelated.closurePaths.includes(other.path));
  const changed = planWorld(
    root,
    direct.files.map((file) =>
      file.path === materialPath
        ? { ...file, source: file.source.replace('#c8d6be', '#b830ec') }
        : file,
    ),
  );
  assert.notEqual(changed.closureHash, cold.closureHash);
  const atlas = (files: typeof expected) => {
    const digest = files.find(([path]) => path === 'chunks/textures/flora_base.png')?.[1];
    assert.ok(digest);
    return digest;
  };
  assert.notEqual(atlas(await build(changed)), atlas(expected));
};

runReplyTest('worker custom flora atlas replies ok', async (probe) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ashfox-flora-'));
  try {
    await assertProjectCell(root);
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
    await assertWorldAtlasReplies(probe, planned, ['flora_base']);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
