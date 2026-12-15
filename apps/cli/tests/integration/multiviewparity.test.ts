import { assertWorldPng } from './support/worldframe';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { commandOutput } from './support/observecheck';
import { WORLD } from './support/multiviewworld';

const VIEWS = ['east_wet', 'east', 'top_map', 'west'];
const viewArgs = VIEWS.flatMap((view) => ['--view', view]);

// Subsequent WebGL views in a multi-view render must match fresh single-view CLI invocations
// byte-for-byte across the same-camera wet-to-dry transition and changed projection.
const runTests = async (): Promise<void> => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ashfox-multiview-parity-'));
  try {
    const world = path.join(root, 'multiview_probe.ashfox');
    fs.writeFileSync(world, WORLD);
    const output = path.join(root, 'views');
    const eastSingle = path.join(root, 'east.png');
    const westSingle = path.join(root, 'west.png');
    const [multi, east, west] = await Promise.all([
      commandOutput(['render', world, ...viewArgs, '--output', output]),
      commandOutput(['render', world, '--view', 'east', '--output', eastSingle]),
      commandOutput(['render', world, '--view', 'west', '--output', westSingle]),
    ]);
    assert.equal(multi.status, 0, multi.stdout + multi.stderr);
    assert.equal(east.status, 0, east.stdout + east.stderr);
    assert.equal(west.status, 0, west.stdout + west.stderr);
    const eastMulti = fs.readFileSync(path.join(output, 'east.png'));
    const westMulti = fs.readFileSync(path.join(output, 'west.png'));
    assertWorldPng(eastMulti, 96, 64, 'east');
    assertWorldPng(westMulti, 96, 64, 'west');
    assert.equal(Buffer.compare(eastMulti, fs.readFileSync(eastSingle)), 0, 'east PNG parity');
    assert.equal(Buffer.compare(westMulti, fs.readFileSync(westSingle)), 0, 'west PNG parity');
    assert.notEqual(Buffer.compare(eastMulti, westMulti), 0);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
};

runTests()
  .then(() => console.log('multi-view render CLI parity test ok'))
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
