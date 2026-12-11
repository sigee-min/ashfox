import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(new URL('./ciRuntimeTrace.mjs', import.meta.url));
const transition = 'packages/engine-core/tests/animation/steptransition.test.ts';
const math = 'packages/engine-core/tests/program/math.test.ts';
const scratch = mkdtempSync(path.join(tmpdir(), 'ashfox-runtime-trace-test-'));
const run = (...args) =>
  execFileSync(process.execPath, [script, ...args], {
    encoding: 'utf8',
    env: {
      ...process.env,
      ASHFOX_TEST_FILES: path.join(scratch, 'unused-shard-list.json'),
      ASHFOX_TEST_SHARD: '2/7',
    },
  });

try {
  // Invoke static's command with ambient shard inputs. Its trace must stay bounded.
  run('--out-dir', scratch);
  const tracePath = path.join(scratch, 'runtime-trace.json');
  const trace = JSON.parse(readFileSync(tracePath, 'utf8'));
  const validation = JSON.parse(
    readFileSync(path.join(scratch, 'runtime-trace-validation.json'), 'utf8'),
  );
  assert.equal(trace.scope, 'smoke');
  assert.deepEqual(Object.keys(trace.units), [transition, math]);
  assert.ok(
    trace.units[transition].reads.some(
      ([file, name]) =>
        file === 'packages/engine-core/src/animation/bake.ts' && name === 'bakeClip',
    ),
    'the animation export read is traced',
  );
  assert.ok(
    trace.units[math].reads.some(
      ([file, name]) => file === 'packages/engine-core/src/math/vec3.ts' && name === 'cleanVec3',
    ),
    'the direct import is traced',
  );
  assert.equal(validation.scope, 'smoke');
  assert.equal(validation.unitsExpected, 2);
  assert.equal(validation.unitsTraced, 2);
  assert.equal(validation.ok, true);
  assert.match(run('--validate-only', tracePath), /scope=smoke .*units=2\/2 .*ok=true/);
} finally {
  rmSync(scratch, { recursive: true, force: true });
}

console.log('CI runtime trace tests ok');
