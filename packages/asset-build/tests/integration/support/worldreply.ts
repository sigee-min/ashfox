import assert from 'node:assert/strict';
import type { DirectoryFile } from '@ashfox/engine-core';
import type { Artifact } from '../../../../../packages/asset-build/src/bundle/contract';
import { executeWorkerTask } from '../../../../../packages/asset-build/src/node/workerTask';
import {
  assertTargetReply,
  fixture,
  secondTarget,
  target,
  targetFiles,
  type Probe,
  type WorkerTaskInput,
} from './workerreply';

const worldSource = (declarations: string) => `ashfox 1
world reply_world {
  ${declarations}
  terrain { size = 128u; chunk_size = 64u; streaming = true; seed = 9; }
  region core { landform = island; at = (0, 0); radius = 56; elevation = 64; climate = temperate; }
  cave grotto { entrance = (12, 8, 12); path = [(24, 8, 20)]; radius = 3; profile = karst_cavern; }
}`;

const WORLD_PNG_NAMES = [
  'terrain_base',
  'terrain_mr',
  'terrain_normal',
  'terrain_ao_lut',
  'flora_base',
];

type WorldTask = Extract<WorkerTaskInput, { kind: 'build-world' }>;

export const assertWorldAtlasReplies = async (
  probe: Probe,
  task: WorldTask,
  disposableNames: readonly string[],
  expected?: ReturnType<typeof targetFiles>,
): Promise<void> => {
  const localBytes = expected ?? targetFiles(await executeWorkerTask(task));
  // Reuse the worker: detaching cached atlas bytes corrupts later builds, whereas
  // newly encoded PNGs must transfer on every build (including across multiple targets).
  for (let run = 0; run < 2; run += 1) {
    const { value, report } = await probe.run({ ...task, chunkWorkers: run === 0 ? 2 : 1 });
    assert.equal(value.kind, 'build-world');
    assertTargetReply(report, /\.(glb|bin)$/);
    const textures = report.files.filter((f) => f.path.endsWith('.png'));
    assert.equal(textures.length, WORLD_PNG_NAMES.length * task.targets.length);
    for (const name of WORLD_PNG_NAMES) {
      const path = `chunks/textures/${name}.png`;
      const copies = textures.filter((f) => f.path === path);
      assert.equal(copies.length, task.targets.length, path);
      assert.ok(
        copies.every((f) => f.transferred === disposableNames.includes(name)),
        `${path} must be ${disposableNames.includes(name) ? 'transferred' : 'retained'}`,
      );
      const first: Artifact = value.targets[0]!.files.find((f) => f.path === path)!;
      const second: Artifact = value.targets[1]!.files.find((f) => f.path === path)!;
      assert.equal(first.bytes.buffer, second.bytes.buffer, `${path} backing store is shared`);
    }
    assert.deepEqual(targetFiles(value), localBytes);
  }
};

export const worldReplyTask = (
  additionalFiles?: readonly DirectoryFile[],
  declarations = '',
): WorldTask => ({
  kind: 'build-world',
  ...fixture('reply_world', 'reply_world.ashfox', worldSource(declarations), additionalFiles),
  targets: [target, secondTarget],
  chunkWorkers: 1,
});
