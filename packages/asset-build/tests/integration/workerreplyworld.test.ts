import assert from 'node:assert/strict';
import { prepareWorldWorkspaceEntry } from '@ashfox/engine-core';
import { executeWorkerTask } from '../../../../packages/asset-build/src/node/workerTask';
import { packWorldBuffer } from '../../../../packages/asset-build/src/node/worldShared';
import {
  assertTargetReply,
  digest,
  runReplyTest,
  type Result,
  type WorkerTaskInput,
} from './support/workerreply';
import { assertWorldAtlasReplies, worldReplyTask } from './support/worldreply';

const chunkHashes = (value: Result) => {
  assert.equal(value.kind, 'build-world-chunk');
  return value.chunks.map((chunk) => [
    chunk.cx,
    chunk.cz,
    digest(chunk.draft.binary),
    digest(chunk.heightBinBytes),
    digest(chunk.navBinBytes),
    chunk.subBinBytes ? digest(chunk.subBinBytes) : null,
  ]);
};

runReplyTest('worker world chunk and default atlas replies ok', async (probe) => {
  await assertWorldAtlasReplies(
    probe,
    { ...worldReplyTask(), settings: { blocks: { tilePx: 64 } } },
    ['terrain_base', 'terrain_mr', 'terrain_normal'],
  );
  const task = worldReplyTask();
  const prepared = prepareWorldWorkspaceEntry(task.configuration, task.files);
  assert.ok(prepared.ok, prepared.ok ? undefined : JSON.stringify(prepared.diagnostics));
  const chunkTask: WorkerTaskInput = {
    kind: 'build-world-chunk',
    worldKey: 'reply-world-chunks',
    ...packWorldBuffer(prepared.world, true),
    coordinates: [
      [0, 0],
      [1, 1],
    ],
  };
  const chunks = await probe.run(chunkTask);
  assertTargetReply(chunks.report, /\.(glb|bin)$/);
  assert.equal(chunks.report.files.length, 7);
  assertTargetReply(chunks.report, /\.sub\.bin$/);
  assert.deepEqual(chunkHashes(chunks.value), chunkHashes(await executeWorkerTask(chunkTask)));
  await assertWorldAtlasReplies(probe, task, ['terrain_base', 'terrain_mr', 'terrain_normal']);
});
