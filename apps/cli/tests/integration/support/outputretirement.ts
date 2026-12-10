import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { mock } from 'node:test';
import { withOutputLocks, type Snapshot } from '@ashfox/asset-build';
import { acquireWriterLock } from '../../../../../packages/asset-build/src/node/outputLock';

/** Persistent faults must not strand a live owner after the caller unwinds. */
export const exercisePendingRetirement = async (
  snapshot: Snapshot,
  outputs: readonly string[],
): Promise<void> => {
  const last = outputs.at(-1)!;
  const writer = path.join(last, '.writer');
  const transition = path.join(last, '.writer-transition');
  const rename = fs.renameSync;
  for (const rollback of [false, true]) {
    const attempts = { writer: 0, transition: 0 };
    const fault = mock.method(fs, 'renameSync', (source: fs.PathLike, target: fs.PathLike) => {
      if (rollback && target === writer) throw new Error('injected writer acquisition failure');
      if (source === writer) {
        attempts.writer++;
        throw new Error('persistent writer retirement failure');
      }
      if (source === transition) {
        attempts.transition++;
        throw new Error('persistent transition retirement failure');
      }
      rename(source, target);
    });
    let acted = false;
    try {
      await assert.rejects(
        withOutputLocks(snapshot, async () => {
          acted = true;
          for (const output of outputs) assert.ok(fs.existsSync(path.join(output, '.writer')));
        }),
        AggregateError,
      );
      assert.equal(acted, !rollback);
      // Two immediate retirement attempts at each site, including the initial transition
      // retirement on the committed acquisition and its final release.
      assert.deepEqual(
        attempts,
        rollback ? { writer: 0, transition: 2 } : { writer: 2, transition: 4 },
      );
      assert.equal(fs.existsSync(writer), !rollback);
      assert.ok(fs.existsSync(transition));
      for (const output of outputs.slice(0, -1)) {
        assert.deepEqual(fs.readdirSync(output), ['owner.json'], output);
      }
    } finally {
      fault.mock.restore();
    }

    // Neither the failed acquisition nor the unwound publication returned a release
    // handle to the caller. The next build in this process must recover both records.
    await withOutputLocks(snapshot, async () => {
      for (const output of outputs) assert.ok(fs.existsSync(path.join(output, '.writer')));
      assert.throws(() => acquireWriterLock(last), { code: 'output.locked' });
    });
    for (const output of outputs) assert.deepEqual(fs.readdirSync(output), ['owner.json'], output);
  }
};
