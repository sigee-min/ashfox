import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { setImmediate as nextTurn } from 'node:timers/promises';
import * as delivery from '../../src/export/targets/gltf/world/regional';
import { registerTest } from '../support/pending';
import { NEAR, deliveryWorld, ready } from '../support/regionaldelivery';

/**
 * The walk of the tile tree asks its pool ahead (#3721): the output keeps its order however the
 * pool answers, it holds no more than a bounded number of tiles, and a walk that fails, is
 * cancelled or is left asks for nothing more.
 */
const SIZE = 4;

/** Answers the newest open job first, one per turn; the job numbered `dies` fails. */
const newestFirst = (dies = 0) => {
  const log = { asked: 0, closed: false };
  const poolOf = (context: delivery.RegionalContext) => {
    const open: (() => void)[] = [];
    const answer = (): void => {
      open.pop()!();
      if (open.length > 0) setImmediate(answer);
    };
    const run = (job: delivery.RegionalJob) =>
      new Promise<ReturnType<typeof delivery.runRegionalJob>>((resolve, reject) => {
        const turn = (log.asked += 1);
        open.push(() => {
          if (turn === dies) reject(new Error('worker died'));
          else resolve(delivery.runRegionalJob(structuredClone(job), context));
        });
        assert.ok(open.length <= SIZE, 'more jobs open than the pool has workers');
        if (open.length === 1) setImmediate(answer);
      });
    const close = async (): Promise<void> => {
      log.closed = true;
    };
    return { size: SIZE, run, close };
  };
  return { log, poolOf };
};

const named = (output: { kind: string; path?: string; bytes: Uint8Array }): string =>
  `${output.path ?? output.kind} ${createHash('sha256').update(output.bytes).digest('hex')}`;

const run = async (): Promise<void> => {
  await ready();
  const { world } = deliveryWorld(NEAR);
  const drain = async (outputs: ReturnType<typeof delivery.writeRegional>, into: string[]) => {
    let step = await outputs.next();
    while (!step.done) {
      into.push(named(step.value));
      step = await outputs.next();
    }
    return step.value;
  };
  const inline: string[] = [];
  await drain(delivery.writeRegional(world), inline);
  const half = inline.length >> 1;

  const reversed = newestFirst();
  const written: string[] = [];
  const { tiles, marks } = await drain(
    delivery.writeRegional({ ...world, poolOf: reversed.poolOf }),
    written,
  );
  assert.deepEqual(written, inline, 'the order in which jobs are answered reached the output');
  assert.equal(reversed.log.asked, tiles);
  // The first part of the index is the header.
  let rootLevel = 0;
  for await (const { kind, bytes } of delivery.writeRegional(world)) {
    if (kind !== 'index') continue;
    ({ rootLevel } = JSON.parse(new TextDecoder().decode(bytes)) as { rootLevel: number });
    break;
  }
  // Asked, waiting to be given out, and built children of the parents on one path to a root.
  assert.ok(marks.inWork <= SIZE && marks.ready! > 1 && marks.ready! <= SIZE + 1);
  assert.ok(marks.kept! <= 3 * rootLevel + 4, `${marks.kept} built tiles kept`);
  assert.ok(marks.tiles <= SIZE + 1 + 3 * rootLevel + 4, `${marks.tiles} tiles held`);

  const quiet = async (log: { asked: number; closed: boolean }, label: string): Promise<void> => {
    const { asked } = log;
    for (let turn = 0; turn < 4 * SIZE; turn += 1) await nextTurn();
    assert.equal(log.asked, asked, `${label}: asked for more`);
    assert.ok(log.closed, `${label}: the pool stayed open`);
    assert.ok(asked < tiles, `${label}: the walk was at its end`);
  };

  const dying = newestFirst(tiles >> 1);
  const beforeDeath: string[] = [];
  await assert.rejects(
    drain(delivery.writeRegional({ ...world, poolOf: dying.poolOf }), beforeDeath),
    /worker died/,
  );
  assert.deepEqual(beforeDeath, inline.slice(0, beforeDeath.length));
  await quiet(dying.log, 'a failure');

  const cancelled = newestFirst();
  const cancel = new AbortController();
  const outputs = delivery.writeRegional({
    ...world,
    poolOf: cancelled.poolOf,
    signal: cancel.signal,
  });
  await assert.rejects(async () => {
    let count = 0;
    for await (const _ of outputs) if ((count += 1) === half) cancel.abort();
  }, /abort/i);
  await quiet(cancelled.log, 'a cancel');

  const left = newestFirst();
  let count = 0;
  for await (const _ of delivery.writeRegional({ ...world, poolOf: left.poolOf })) {
    if ((count += 1) === half) break;
  }
  await quiet(left.log, 'a caller that stops early');
  console.log(
    `regional walk queue ok (root ${rootLevel}, ${tiles} tiles, ${JSON.stringify(marks)})`,
  );
};

registerTest(run());
