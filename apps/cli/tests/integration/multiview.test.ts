import { runCliAsync, withTempDir } from './support/observecheck';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { parseLastErrorJson, writeProbeWorld } from './support/multiviewworld';

const checkChromeUnavailableAndPrecedence = async (world: string, root: string): Promise<void> => {
  const options = {
    env: { ...process.env, ASHFOX_CHROME_PATH: path.join(root, 'missing-chrome') },
  };
  const gear = path.join(root, 'gear.glb');
  fs.writeFileSync(gear, Uint8Array.of(1, 2, 3));
  const out = (name: string) => path.join(root, name);
  const [equipOut, browserOut, unknownOut, weatherOut, topOut, multiOut] = [
    'equip-rejected.png',
    'browser-missing.png',
    'unknown-view.png',
    'invalid-weather.png',
    'top-no-chrome.png',
    'multi-no-chrome',
  ].map(out);
  const cases = [
    ['render', world, '--view', 'east', '--equip', `main_hand=${gear}`, '--output', equipOut!],
    ['render', world, '--view', 'missing_view', '--output', unknownOut!],
    ['render', world, '--view', 'invalid_weather', '--output', weatherOut!],
    ['render', world, '--view', 'east', '--output', browserOut!],
    ['render', world, '--view', 'top_map', '--output', topOut!],
    ['render', world, '--view', 'east', '--view', 'missing_view', '--output', multiOut!],
    ['render', world, '--view', 'east', '--view', 'east'],
  ];
  const [equipRes, unknownRes, weatherRes, browserRes, topRes, multiRes, argsRes] =
    await Promise.all(cases.map((args) => runCliAsync(args, options)));
  const expectErr = (
    res: { status: number | null; stdout: Buffer; stderr: Buffer },
    status: number,
    code: string,
    missing?: string,
  ) => {
    assert.equal(res.status, status, String(res.stdout) + String(res.stderr));
    const err = parseLastErrorJson(String(res.stderr)).error;
    assert.equal(err.code, code);
    if (missing) assert.ok(!fs.existsSync(missing));
    return err;
  };
  assert.equal(
    expectErr(equipRes!, 2, 'observe.option', equipOut).message,
    'equipment requires a model source',
  );
  expectErr(unknownRes!, 2, 'observe.view', unknownOut);
  expectErr(weatherRes!, 2, 'observe.option', weatherOut);
  const browserErr = expectErr(browserRes!, 3, 'capture.browser', browserOut);
  assert.match(browserErr.message, /Chrome\/Chromium is required for rendering/);
  // A top view is drawn by the renderer of every other view, so it needs Chrome too.
  assert.deepEqual(expectErr(topRes!, 3, 'capture.browser', topOut), browserErr);
  assert.deepEqual(expectErr(multiRes!, 3, 'capture.browser', multiOut), browserErr);
  expectErr(argsRes!, 2, 'observe.arguments');
};

const checkDestinationCollisions = async (world: string, root: string): Promise<void> => {
  const views = ['render', world, '--view', 'top_map', '--view', 'second_map', '--output'];
  const refuses = async (kind: 'file' | 'dangling link'): Promise<void> => {
    const directory = fs.mkdtempSync(path.join(root, 'existing-views-'));
    const occupied = path.join(directory, 'second_map.png');
    if (kind === 'file') fs.writeFileSync(occupied, 'keep');
    else fs.symlinkSync('absent.png', occupied);
    const reply = await runCliAsync([...views, directory], {
      env: { ...process.env, ASHFOX_RENDER_TRACE: '1' },
    });
    const stderr = String(reply.stderr);
    assert.equal(reply.status, 3, stderr);
    assert.equal(parseLastErrorJson(stderr).error.code, 'observe.output');
    assert.ok(parseLastErrorJson(stderr).error.message.includes(occupied));
    assert.doesNotMatch(stderr, /rendering (top_map|second_map)/);
    assert.deepEqual(fs.readdirSync(directory), ['second_map.png']);
    if (kind === 'file') assert.equal(fs.readFileSync(occupied, 'utf8'), 'keep');
    else assert.equal(fs.readlinkSync(occupied), 'absent.png');
  };
  await Promise.all((['file', 'dangling link'] as const).map(refuses));
};

void withTempDir('ashfox-multiview-', async (root) => {
  const world = writeProbeWorld(root);
  await Promise.all([
    checkChromeUnavailableAndPrecedence(world, root),
    checkDestinationCollisions(world, root),
  ]);
});
