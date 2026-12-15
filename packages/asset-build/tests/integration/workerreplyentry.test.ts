import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { markAsUntransferable } from 'node:worker_threads';
import { collectOwnedTransfers } from '../../../../packages/asset-build/src/node/workerPool';
import { executeWorkerTask } from '../../../../packages/asset-build/src/node/workerTask';
import {
  assertTargetReply,
  digest,
  fixture,
  runReplyTest,
  secondTarget,
  target,
  targetFiles,
  type WorkerTaskInput,
} from './support/workerreply';

const assertOwnedTransfers = (): void => {
  const owned = Uint8Array.of(1, 2, 3);
  const alias = new Uint8Array(owned.buffer);
  const partial = Uint8Array.of(4, 5, 6, 7);
  const offset = partial.subarray(1);
  const prefix = partial.subarray(0, 3);
  const shared = new Uint8Array(new SharedArrayBuffer(3));
  shared.set([8, 9, 10]);
  const empty = new Uint8Array(0);
  const marked = Uint8Array.of(11, 12, 13);
  markAsUntransferable(marked.buffer);
  for (const partialViews of [
    [partial, offset, prefix],
    [offset, prefix, partial],
  ]) {
    const views = [owned, alias, ...partialViews, shared, marked, empty];
    const transfers = collectOwnedTransfers(views);
    assert.equal(transfers.length, 1);
    assert.equal(transfers[0], owned.buffer);
  }
  const views = [owned, alias, partial, prefix, offset, shared, marked, empty];
  const expected = views.map(digest);
  const restored = structuredClone(views, { transfer: collectOwnedTransfers(views) });
  assert.equal(owned.byteLength, 0);
  assert.equal(alias.byteLength, 0);
  assert.equal(partial.byteLength, 4);
  assert.equal(shared.byteLength, 3);
  assert.equal(marked.byteLength, 3);
  assert.equal(restored[0]!.buffer, restored[1]!.buffer);
  assert.equal(restored[2]!.buffer, restored[3]!.buffer);
  assert.equal(restored[2]!.buffer, restored[4]!.buffer);
  assert.deepEqual(restored.map(digest), expected);
};

const showcaseFixture = (name: string, folder: string) => {
  const filePath = `assets/${folder}/${name}.ashfox`;
  const source = fs
    .readFileSync(path.join(__dirname, '../../../../docs/showcase', filePath), 'utf8')
    .replace(/  (?:import .* as quay;|place quay\.QuayBeacon .*})\n/g, '');
  return fixture(name, filePath, source);
};

runReplyTest('worker entry replies and owned transfers ok', async (probe) => {
  assertOwnedTransfers();
  const entries: readonly WorkerTaskInput[] = [
    {
      kind: 'build-model',
      ...showcaseFixture('tideline_heron', 'models'),
      targets: [target, secondTarget],
    },
    {
      kind: 'build-sprite',
      ...showcaseFixture('seed_pouch', 'sprites'),
      targets: [
        { ...target, format: 'png' },
        { ...secondTarget, format: 'png' },
      ],
    },
    {
      kind: 'build-structure',
      ...showcaseFixture('kiln_hall', 'structures'),
      targets: [target, secondTarget],
    },
    {
      kind: 'build-vfx',
      ...showcaseFixture('spore_bloom', 'vfx'),
      targets: [target, secondTarget],
    },
  ];
  for (const task of entries) {
    const local = await executeWorkerTask(task);
    const { value, report } = await probe.run(task);
    assertTargetReply(report, task.kind === 'build-sprite' ? /\.png$/ : /\.glb$/);
    if (task.kind === 'build-vfx') assertTargetReply(report, /\.png$/);
    assert.deepEqual(targetFiles(value), targetFiles(local), task.kind);
  }
  const task = entries[0]!;
  assert.equal(task.kind, 'build-model');
  const { value, report } = await probe.run({
    kind: 'check-entry',
    configuration: task.configuration,
    files: task.files,
  });
  assert.equal(value.kind, 'check-entry');
  assert.equal(report.count, 0);
});
