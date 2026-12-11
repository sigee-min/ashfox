import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { runCliAsync } from './support/clispawn';
import { WORLD } from './support/multiviewworld';

test('reuses the compiled world, bundle and browser page for a second view', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ashfox-worldreuse-'));
  const previousTrace = process.env.ASHFOX_RENDER_TRACE;
  t.after(() => {
    if (previousTrace === undefined) delete process.env.ASHFOX_RENDER_TRACE;
    else process.env.ASHFOX_RENDER_TRACE = previousTrace;
    fs.rmSync(root, { recursive: true, force: true });
  });
  process.env.ASHFOX_RENDER_TRACE = '1';
  const world = path.join(root, 'multiview_probe.ashfox');
  const output = path.join(root, 'views');
  fs.writeFileSync(world, WORLD);

  // Both views see the same two chunks, so they should share one asset server and manifest URL.
  const result = await runCliAsync(
    'render',
    world,
    '--view',
    'east_edge',
    '--view',
    'east_edge_again',
    '--output',
    output,
  );
  assert.equal(result.status, 0, result.stderr);
  const stages = result.stderr
    .split('\n')
    .map((line) => line.replace(/^render \+\d+ms /, '').trimEnd())
    .filter((stage) =>
      /^(world compiled|world chunks |world asset server up|browser |rendering )/.test(stage),
    );
  assert.deepEqual(stages, [
    'world compiled',
    'world chunks 2/4',
    'rendering east_edge',
    'world asset server up',
    'browser start',
    'browser ready',
    'rendering east_edge_again',
    'browser closed',
  ]);
  assert.deepEqual(fs.readdirSync(output).sort(), ['east_edge.png', 'east_edge_again.png']);
});
