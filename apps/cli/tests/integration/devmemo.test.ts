import assert from 'node:assert/strict';
import { BuildFailure, type Snapshot } from '@ashfox/asset-build';
import { createMemo } from '../../src/dev/memo';

const snapshot = { hash: 'source-a' } as Snapshot;

const main = async (): Promise<void> => {
  const signal = new AbortController().signal;

  // Worker crashes, OOM and exits without a result are not a function of the source: retried.
  for (const transient of [
    new Error('Worker terminated due to reaching memory limit'),
    new BuildFailure('build.worker', 'Worker exited without result (1)', 3),
  ]) {
    let calls = 0;
    const memo = createMemo(4, signal, async () => {
      calls += 1;
      if (calls === 1) throw transient;
      return 'view';
    });
    assert.equal((await memo.get(snapshot)).ok, false);
    const retried = await memo.get(snapshot);
    assert.deepEqual(retried, { ok: true, value: 'view' });
    assert.equal(memo.compiles(), 2);
  }

  // Source diagnostics are deterministic for the key: cached, never recompiled.
  const memo = createMemo(4, signal, async () => {
    throw new BuildFailure('compile.syntax', 'Unexpected token', 2);
  });
  const first = await memo.get(snapshot);
  assert.equal(first.ok, false);
  assert.equal((await memo.get(snapshot)).ok, false);
  assert.equal(memo.compiles(), 1);

  process.stdout.write('devmemo: transient failures retry, source failures stay cached\n');
};

void main().catch((error: unknown) => {
  process.stderr.write(`${error instanceof Error ? error.stack : String(error)}\n`);
  process.exit(1);
});
