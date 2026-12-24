import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { writeProbeWorld } from './support/multiviewworld';
import { commandOutput } from './support/observecheck';

// The one capture that is drawn here: two views into a directory, as a retry finds it once the
// occupied file of a refused run is gone.
const run = async (): Promise<void> => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ashfox-multiview-capture-'));
  try {
    const world = writeProbeWorld(root);
    const directory = fs.mkdtempSync(path.join(root, 'existing-views-'));
    const views = ['render', world, '--view', 'top_map', '--view', 'second_map', '--output'];
    const reply = await commandOutput([...views, directory]);
    assert.equal(reply.status, 0, reply.stderr);
    assert.deepEqual(fs.readdirSync(directory).sort(), ['second_map.png', 'top_map.png']);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
};

run()
  .then(() => console.log('multi-view capture test ok'))
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
