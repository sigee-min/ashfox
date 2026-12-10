import assert from 'node:assert/strict';
import { BuildFailure, type Snapshot } from '@ashfox/asset-build';
import { createMemo } from '../../src/dev/memo';

const snapshot = { hash: 'source-a' } as Snapshot;
const otherSnapshot = { ...snapshot, hash: 'source-b' };

const main = async (): Promise<void> => {
  const signal = new AbortController().signal;

  // Worker crashes, OOM, cancellations and timeouts are not a function of the source: retried.
  for (const transient of [
    new Error('Worker terminated due to reaching memory limit'),
    new BuildFailure('build.worker', 'Worker exited without result (1)', 3),
    new BuildFailure('build.cancelled', 'Compilation cancelled', 130),
    new BuildFailure('build.timeout', 'Compilation exceeded 300 seconds', 3),
  ]) {
    let calls = 0;
    const memo = createMemo(4, signal, async () => {
      calls += 1;
      if (calls === 1) throw transient;
      return 'view';
    });
    const first = memo.get(snapshot);
    assert.equal(memo.get(snapshot), first);
    const other = memo.get(otherSnapshot);
    assert.deepEqual(await first, {
      ok: false,
      diagnostics: [
        {
          severity: 'error',
          code: transient instanceof BuildFailure ? transient.code : 'dev.compile',
          message: transient.message,
        },
      ],
    });
    assert.deepEqual(await other, { ok: true, value: 'view' });
    const retry = memo.get(snapshot);
    assert.notEqual(retry, first);
    assert.deepEqual(await retry, { ok: true, value: 'view' });
    assert.equal(memo.get(snapshot), retry);
    assert.equal(memo.get(otherSnapshot), other);
    assert.equal(memo.compiles(), 3);
  }

  // Source diagnostics are deterministic for the key: cached, never recompiled.
  const memo = createMemo(4, signal, async () => {
    throw new BuildFailure('compile.syntax', 'Unexpected token', 2);
  });
  for (const input of [snapshot, otherSnapshot]) {
    const first = memo.get(input);
    assert.deepEqual(await first, {
      ok: false,
      diagnostics: [{ severity: 'error', code: 'compile.syntax', message: 'Unexpected token' }],
    });
    assert.equal(memo.get(input), first);
  }
  assert.equal(memo.compiles(), 2);

  process.stdout.write('devmemo: transient failures retry, source failures stay cached\n');
};

void main().catch((error: unknown) => {
  process.stderr.write(`${error instanceof Error ? error.stack : String(error)}\n`);
  process.exit(1);
});
