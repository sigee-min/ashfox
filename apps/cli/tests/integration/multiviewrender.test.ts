import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { KIT, WORLD } from './support/multiviewworld';
import { commandOutput } from './support/observecheck';
import { assertWorldPng } from './support/worldframe';

const VIEWS = ['east_wet', 'east', 'top_map', 'west'];
const viewArgs = VIEWS.flatMap((view) => ['--view', view]);

const assertUsage = async (
  input: string,
  args: readonly string[],
  message: RegExp,
): Promise<void> => {
  const result = await commandOutput(['render', input, ...args]);
  assert.equal(result.status, 2, result.stdout + result.stderr);
  const reply = JSON.parse(result.stdout + result.stderr);
  assert.equal(reply.error.code, 'observe.arguments');
  assert.match(reply.error.message, message);
};

const enableTrace = (): (() => void) => {
  const previous = process.env.ASHFOX_RENDER_TRACE;
  process.env.ASHFOX_RENDER_TRACE = '1';
  return () => {
    if (previous === undefined) delete process.env.ASHFOX_RENDER_TRACE;
    else process.env.ASHFOX_RENDER_TRACE = previous;
  };
};

const renderTraced = async (world: string, args: readonly string[]): Promise<readonly string[]> => {
  const result = await commandOutput(['render', world, ...args]);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.equal(result.stdout, '');
  return result.stderr.split('\n').map((l) => l.trimEnd().replace(/^render \+\d+ms /, ''));
};

const runTests = async (): Promise<void> => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ashfox-multiview-'));
  try {
    const world = path.join(root, 'multiview_probe.ashfox');
    fs.writeFileSync(world, WORLD);
    fs.writeFileSync(path.join(root, 'kit.ashfox'), KIT);
    const rejected = path.join(root, 'rejected');
    const sprite = path.resolve(
      __dirname,
      '../../../../docs/showcase/assets/sprites/seed_pouch.ashfox',
    );
    await Promise.all([
      assertUsage(world, viewArgs, /require --output <dir>/),
      assertUsage(world, [...viewArgs, '--output', '-'], /require --output <dir>/),
      assertUsage(
        world,
        ['--view', 'east', '--view', 'east', '--output', rejected],
        /Duplicate --view/,
      ),
      assertUsage(world, [...viewArgs, '--output', world], /require an output directory/),
      assertUsage(sprite, [...viewArgs, '--output', rejected], /require a world source/),
    ]);
    assert.ok(!fs.existsSync(rejected));

    for (const [last, flags, code] of [
      ['missing', [], 'observe.view'],
      ['top_map', ['--camera', 'portrait_subject'], 'observe.option'],
    ] as const) {
      const output = path.join(root, last);
      const restore = enableTrace();
      const result = await commandOutput([
        'render',
        world,
        '--view',
        'east',
        '--view',
        'west',
        '--view',
        last,
        ...flags,
        '--output',
        output,
      ]).finally(restore);
      assert.equal(result.status, 2, result.stderr);
      assert.ok(result.stderr.includes(code), result.stderr);
      assert.ok(!fs.existsSync(output));
    }

    const output = path.join(root, 'views');
    const singles = Object.fromEntries(VIEWS.map((v) => [v, path.join(root, `${v}.png`)]));
    const restoreTrace = enableTrace();
    const [multiTrace, eastWetResult, eastResult, westResult, topMapTrace] = await Promise.all([
      renderTraced(world, [...viewArgs, '--output', output]),
      commandOutput(['render', world, '--view', 'east_wet', '--output', singles.east_wet!]),
      commandOutput(['render', world, '--view', 'east', '--output', singles.east!]),
      commandOutput(['render', world, '--view', 'west', '--output', singles.west!]),
      renderTraced(world, ['--view', 'top_map', '--output', singles.top_map!]),
    ]).finally(restoreTrace);
    for (const r of [eastWetResult, eastResult, westResult]) {
      assert.equal(r.status, 0, r.stdout + r.stderr);
    }
    assert.equal(multiTrace.filter((s) => s === 'browser start').length, 1);
    assert.equal(topMapTrace.filter((s) => s === 'browser start').length, 0);
    assert.deepEqual(fs.readdirSync(output).sort(), VIEWS.map((v) => `${v}.png`).sort());
    for (const view of VIEWS) {
      const many = fs.readFileSync(path.join(output, `${view}.png`));
      assertWorldPng(many, 96, 64, view);
      assert.equal(Buffer.compare(many, fs.readFileSync(singles[view]!)), 0, `${view} parity`);
    }
    assert.notEqual(
      Buffer.compare(
        fs.readFileSync(path.join(output, 'east.png')),
        fs.readFileSync(path.join(output, 'west.png')),
      ),
      0,
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
};

runTests()
  .then(() => console.log('multi-view render CLI test ok'))
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
