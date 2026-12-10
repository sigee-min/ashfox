import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { mock } from 'node:test';
import { readSingleSnapshot, type Snapshot } from '@ashfox/asset-build';
import { prepare, prepareObservation, sealObservation } from '../../src/observe/prepare';
import { prepareWorker } from '../../src/observe/worker';
import { startWorldAssetServer } from '../../src/observe/worldServer';
import { writeGreenvaleWorkspace } from './support/greenvale';

const ENTRY = 'worlds/greenvale.ashfox';
const TAVERN = 'structures/tavern.ashfox';
const SHARED = 'structures/medieval.ashfox';
const DEPENDENCIES = [
  TAVERN,
  SHARED,
  'structures/trees/scots_pine.ashfox',
  'structures/civil/bridge_arch.ashfox',
  'structures/civil/bridge_timber.ashfox',
];

const createInputs = (temp: string) => {
  const file = writeGreenvaleWorkspace(temp);
  const root = path.join(temp, 'assets');
  const original = fs.readFileSync(path.join(root, TAVERN), 'utf8');
  fs.writeFileSync(
    path.join(root, TAVERN),
    original.replace('std/structure/arch/medieval', './medieval.ashfox'),
  );
  fs.copyFileSync(
    path.resolve(__dirname, '../../../../library/std/structure/arch/medieval.ashfox'),
    path.join(root, SHARED),
  );
  const files = Object.fromEntries(
    DEPENDENCIES.map((relative) => [relative, fs.readFileSync(path.join(root, relative), 'utf8')]),
  );
  const memory = { name: ENTRY, source: fs.readFileSync(file, 'utf8'), files };
  return { file, root, memory };
};

type Fixture = ReturnType<typeof createInputs>;

const sealInputs = ({ file, memory }: Fixture) => {
  const disk = sealObservation({ file });
  const inline = sealObservation(memory);
  assert.deepEqual(disk, readSingleSnapshot(file), 'observation must use the snapshot owner');
  assert.deepEqual(inline.files, disk.files);
  assert.equal(inline.hash, disk.hash);
  assert.equal(inline.configuration, disk.configuration);
  const paths = disk.files.map((entry) => entry.path);
  assert.deepEqual(
    paths.filter((p) => p.startsWith('assets/')),
    [ENTRY, ...DEPENDENCIES].map((p) => `assets/${p}`).sort(),
  );
  assert.ok(paths.includes('library/std/core/look/presets.ashfox'), 'implicit world look');
  assert.ok(
    paths.includes('library/std/structure/tree/palette.ashfox'),
    'transitive standard library',
  );
  assert.deepEqual(paths, [...paths].sort());
  const reversed = Object.fromEntries(Object.entries(memory.files).reverse());
  assert.equal(sealObservation({ ...memory, files: reversed }).hash, disk.hash);
  return { disk, inline };
};

const verifyBoundaries = ({ file, root, memory }: Fixture): void => {
  const missing = { ...memory.files };
  delete missing[SHARED];
  assert.throws(() => sealObservation({ ...memory, files: missing }), { code: 'observe.source' });
  const sharedPath = path.join(root, SHARED);
  fs.rmSync(sharedPath);
  assert.throws(() => sealObservation({ file }), { code: 'source.import' });
  const original = memory.files[SHARED]!;
  const atLimit = original.padEnd(20_000, ' ');
  fs.writeFileSync(sharedPath, atLimit);
  assert.equal(
    sealObservation({ file }).hash,
    sealObservation({ ...memory, files: { ...memory.files, [SHARED]: atLimit } }).hash,
  );
  const oversized = atLimit + ' '.repeat(262145 - Buffer.byteLength(atLimit));
  fs.writeFileSync(sharedPath, oversized);
  assert.throws(() => sealObservation({ file }), { code: 'source.budget' });
  assert.throws(
    () => sealObservation({ ...memory, files: { ...memory.files, [SHARED]: oversized } }),
    { code: 'observe.source' },
  );
  fs.writeFileSync(sharedPath, original);
  assert.throws(
    () => sealObservation({ ...memory, files: { ...memory.files, 'unused.ashfox': original } }),
    { code: 'observe.source' },
  );
};

const verifyStaleWorker = async (fixture: Fixture, temp: string): Promise<void> => {
  const { file, root, memory } = fixture;
  const child = path.join(root, SHARED);
  const staleWorker = path.join(temp, 'change.cjs');
  fs.writeFileSync(
    staleWorker,
    `
    const { parentPort } = require('node:worker_threads');
    require('node:fs').appendFileSync(${JSON.stringify(child)}, '\\n// new revision\\n');
    parentPort.postMessage({ ok: true, value: { kind: 'world', revision: 'candidate', files: [] } });
  `,
  );
  await assert.rejects(prepareWorker(staleWorker, { file }, new AbortController().signal), {
    code: 'observe.stale',
  });
  assert.notEqual(sealObservation({ file }).hash, sealObservation(memory).hash);
};

const assertPreparedFromSealed = async (disk: Snapshot, inline: Snapshot): Promise<void> => {
  const options = { previewView: 'top_wide' };
  const sync = prepare(disk, options);
  const async = await prepareObservation(inline, options);
  const asyncDisk = await prepareObservation(disk, options);
  assert.equal(sync.kind, 'world');
  assert.equal(async.kind, 'world');
  assert.equal(sync.revision, disk.hash);
  assert.equal(async.revision, inline.hash);
  assert.equal(sync.files, disk.files);
  assert.equal(async.files, inline.files);
  assert.equal(asyncDisk.files, disk.files);
  assert.equal(asyncDisk.revision, disk.hash);
  assert.equal(sync.worldView?.world.heightfield.chunksPerAxis, 2);
  assert.deepEqual(sync.worldView?.world.settlements, async.worldView?.world.settlements);
  const full = prepare(disk);
  assert.equal(full.files, disk.files);
  assert.equal(full.product?.kind, 'world');
  const { world, bundle, sourcePath } = full.product;
  const server = await startWorldAssetServer(world, bundle, {
    sourcePath,
    files: full.files,
    workspace: disk.config,
  });
  try {
    assert.ok(server.structures.tavern);
    const reply = await fetch(server.structures.tavern);
    assert.equal(reply.status, 200);
    assert.equal(
      Buffer.from(await reply.arrayBuffer())
        .subarray(0, 4)
        .toString(),
      'glTF',
    );
  } finally {
    await server.close();
  }
};

const verifyNoSourceReads = async (
  fixture: Fixture,
  disk: Snapshot,
  inline: Snapshot,
): Promise<void> => {
  // All file-backed sources may disappear after sealing; keep the root present to ensure
  // a filesystem-based render expansion would actually try to walk it.
  fs.rmSync(path.join(fixture.root, 'structures'), { recursive: true });
  fs.rmSync(path.join(fixture.root, 'worlds'), { recursive: true });
  const exists = mock.method(fs, 'existsSync');
  const read = mock.method(fs, 'readFileSync');
  const open = mock.method(fs, 'openSync');
  try {
    await assertPreparedFromSealed(disk, inline);
    const consultedPaths = [...exists.mock.calls, ...read.mock.calls, ...open.mock.calls]
      .map((call) => call.arguments[0])
      .filter(
        (file) =>
          typeof file === 'string' &&
          (file === fixture.root || file.startsWith(fixture.root + path.sep)),
      );
    assert.deepEqual(consultedPaths, [], 'preparation and serving must not consult live sources');
  } finally {
    exists.mock.restore();
    read.mock.restore();
    open.mock.restore();
  }
};

const run = async (): Promise<void> => {
  const temp = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'ashfox-world-seal-'));
  try {
    const fixture = createInputs(temp);
    const { disk, inline } = sealInputs(fixture);
    verifyBoundaries(fixture);
    await verifyStaleWorker(fixture, temp);
    await verifyNoSourceReads(fixture, disk, inline);
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
};

run().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
