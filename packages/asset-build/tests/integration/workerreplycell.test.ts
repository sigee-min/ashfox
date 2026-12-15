import assert from 'node:assert/strict';
import { executeWorkerTask } from '../../../../packages/asset-build/src/node/workerTask';
import { materialPath, other, planWorld, source, withFloraRoot } from './support/florareply';
import { targetFiles } from './support/workerreply';
import { worldReplyTask } from './support/worldreply';

const catalog = {
  path: 'assets/sprites/flora/catalog.ashfox',
  source: 'ashfox 1\nmodule catalog { import "./frond.ashfox" as quartz_sedge; }',
};
const frond = {
  path: 'assets/sprites/flora/frond.ashfox',
  source: source.replace('short_grass', 'frond'),
};

withFloraRoot(async (root) => {
  const plants = {
    path: 'plants.ashfox',
    source: `ashfox 1 module plants {
      export design Sedge : flora { tags = [sedge]; form = cross; texture = quartz_sedge; }
    }`,
  };
  const direct = {
    ...worldReplyTask(
      [catalog, frond, plants],
      `
    import "./plants.ashfox" as plants;
    flora { asset = plants.Sedge; density = 0.8; habitat = temperate_forest; }
  `,
    ),
    settings: { blocks: { tilePx: 16 as const } },
  };
  const cold = planWorld(root, direct.files);
  for (const path of [plants.path, catalog.path, frond.path, materialPath])
    assert.ok(cold.closurePaths.includes(path));
  const warm = planWorld(root, direct.files);
  assert.deepEqual(warm, cold);
  const build = async (plan: typeof cold) =>
    targetFiles(
      await executeWorkerTask({ ...direct, configuration: plan.subConfigJson, files: plan.files }),
    );
  const expected = targetFiles(await executeWorkerTask(direct));
  // Identical plans above make a second execution of the same task redundant.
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
})
  .then(() => console.log('worker project flora cell replies ok'))
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
