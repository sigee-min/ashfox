import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { mock } from 'node:test';
import { readSingleSnapshot, type Snapshot } from '@ashfox/asset-build';
import type { WorldGltfBundle } from '@ashfox/engine-core';
import { ChromeRenderer } from '../../src/observe/chrome';
import { runMediaCommand } from '../../src/observe/cli';
import { prepare, prepareObservation, sealObservation } from '../../src/observe/prepare';
import { prepareWorker } from '../../src/observe/worker';
import { startPreparedWorldAssetServer } from '../../src/observe/worldAssets';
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

const verifySingleSealInvocation = async (fixture: Fixture, temp: string): Promise<void> => {
  const prepareMod: typeof import('../../src/observe/prepare') = require('../../src/observe/prepare');
  const operationsMod: typeof import('../../src/observe/operations') = require('../../src/observe/operations');
  const viewValidationMod: typeof import('../../src/observe/viewValidation') = require('../../src/observe/viewValidation');
  const workerMod: typeof import('../../src/observe/worker') = require('../../src/observe/worker');
  const sealSpy = mock.fn(prepareMod.sealObservation);
  const previewSizeSpy = mock.fn(viewValidationMod.worldRenderPreviewSize);
  const workerSpy = mock.fn(workerMod.prepareWorker);
  const renderSpy = mock.fn(async () => ({ mime: 'image/png', bytes: Uint8Array.of(137, 80) }));
  const sealHook = mock.getter(prepareMod, 'sealObservation', () => sealSpy);
  const previewSizeHook = mock.getter(
    viewValidationMod,
    'worldRenderPreviewSize',
    () => previewSizeSpy,
  );
  const renderHook = mock.getter(operationsMod, 'renderMedia', () => renderSpy);
  const workerHook = mock.getter(workerMod, 'prepareWorker', () => workerSpy);
  const warmupHook = mock.method(ChromeRenderer.prototype, 'warmupWorld', async () => {});
  const closeHook = mock.method(ChromeRenderer.prototype, 'close', async () => {});
  const stubWorker = path.join(temp, 'single-seal-worker.cjs');
  fs.writeFileSync(
    stubWorker,
    `
    const { parentPort } = require('node:worker_threads');
    parentPort.postMessage({
      ok: true,
      value: { kind: 'world', revision: 'candidate', declarations: { outputs: [], previews: [] }, files: [] },
    });
  `,
  );
  const outPng = path.join(temp, 'single-seal.png');
  const controller = new AbortController();
  try {
    await runMediaCommand(
      ['render', fixture.file, '--view', 'perspective', '--output', outPng],
      stubWorker,
      controller.signal,
    );
    assert.equal(sealSpy.mock.callCount(), 1, 'render invocation must seal exactly once');
    assert.equal(previewSizeSpy.mock.callCount(), 1);
    assert.equal(workerSpy.mock.callCount(), 1);
    assert.equal(warmupHook.mock.callCount(), 1);
    const sealed = sealSpy.mock.calls[0]?.result;
    assert.ok(sealed, 'single seal returned a snapshot');
    assert.equal(
      previewSizeSpy.mock.calls[0]?.arguments[0],
      sealed,
      'warmup sizing must reuse the single sealed snapshot',
    );
    assert.equal(
      workerSpy.mock.calls[0]?.arguments[1],
      sealed,
      'prepareWorker must reuse the single sealed snapshot',
    );
    assert.deepEqual(warmupHook.mock.calls[0]?.arguments, [320, 200, controller.signal]);
  } finally {
    closeHook.mock.restore();
    warmupHook.mock.restore();
    workerHook.mock.restore();
    renderHook.mock.restore();
    previewSizeHook.mock.restore();
    sealHook.mock.restore();
  }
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
  await assert.rejects(
    prepareWorker(
      staleWorker,
      sealObservation({ file }),
      new AbortController().signal,
      undefined,
      file,
    ),
    {
      code: 'observe.stale',
    },
  );
  assert.notEqual(sealObservation({ file }).hash, sealObservation(memory).hash);
};

/** Check the wire contract directly, without reimplementing the HTTP adapter. */
const getAsset = async (url: string | URL): Promise<Response> => {
  const response = await fetch(url, { headers: { Origin: 'null' } });
  assert.equal(response.headers.get('access-control-allow-origin'), 'null', String(url));
  assert.equal(response.headers.get('connection'), 'close', String(url));
  return response;
};

const assertAsset = async (url: string | URL, mime: string, bytes: Uint8Array): Promise<void> => {
  const response = await getAsset(url);
  assert.equal(response.status, 200, String(url));
  assert.equal(response.headers.get('content-type'), mime, String(url));
  const received = Buffer.from(await response.arrayBuffer());
  assert.equal(Buffer.compare(received, bytes), 0, `exact bytes of ${url}`);
};

const assertMissingAsset = async (url: URL): Promise<void> => {
  const response = await getAsset(url);
  assert.equal(response.status, 404, String(url));
  assert.equal(response.headers.get('content-type'), null, String(url));
  assert.equal((await response.arrayBuffer()).byteLength, 0, String(url));
};

const verifyPreparedAssets = async (bundle: WorldGltfBundle): Promise<void> => {
  // Make canopy presence and sidecar bytes independent of the world's generated flora and life.
  const canopyGlbPath = 'world_canopy.glb';
  const canopyGlbBytes = Uint8Array.of(0, 255, 42);
  const tavern = Uint8Array.of(1, 128, 0);
  const bridge = Uint8Array.of(2, 0, 255);
  const npc = { path: 'npcs/resident.bat.bin', bytes: Uint8Array.of(3, 0, 127) };
  const structures = new Map([
    ['tavern', tavern],
    ['bridge_arch', bridge],
  ]);
  const server = await startPreparedWorldAssetServer(
    { ...bundle, canopyGlbPath, canopyGlbBytes },
    structures,
    [npc],
  );
  const url = (file: string): URL => new URL(file, server.manifestUrl);
  try {
    assert.equal(server.manifestUrl, url(bundle.manifestPath).href);
    assert.deepEqual(server.structures, {
      tavern: url('structures/tavern.glb').href,
      bridge_arch: url('structures/bridge_arch.glb').href,
    });
    await assertAsset(
      server.manifestUrl,
      'application/json; charset=utf-8',
      Buffer.from(bundle.manifestJson, 'utf8'),
    );
    await assertAsset(url(bundle.horizonGlbPath), 'model/gltf-binary', bundle.horizonGlbBytes);
    await assertAsset(url(canopyGlbPath), 'model/gltf-binary', canopyGlbBytes);
    assert.ok(bundle.textures.length >= 2);
    for (const texture of bundle.textures) {
      await assertAsset(url(texture.path), 'image/png', texture.bytes);
    }
    assert.ok(bundle.chunks.length >= 2);
    for (const chunk of bundle.chunks) {
      await assertAsset(url(chunk.glbPath), 'model/gltf-binary', chunk.glbBytes);
    }
    await assertAsset(url('structures/tavern.glb'), 'model/gltf-binary', tavern);
    await assertAsset(url('structures/bridge_arch.glb'), 'model/gltf-binary', bridge);
    await assertAsset(url(npc.path), 'application/octet-stream', npc.bytes);
    for (const missing of [
      'missing.world.json',
      'missing_canopy.glb',
      'chunks/missing.png',
      'chunks/missing.glb',
      'structures/missing.glb',
      'npcs/missing.bat.bin',
    ]) {
      await assertMissingAsset(url(missing));
    }
  } finally {
    await server.close();
  }
};

const verifyAbsentCanopy = async (bundle: WorldGltfBundle): Promise<void> => {
  const { canopyGlbPath, canopyGlbBytes, ...withoutCanopy } = bundle;
  const server = await startPreparedWorldAssetServer(withoutCanopy, new Map(), []);
  try {
    assert.deepEqual(server.structures, {});
    await assertMissingAsset(new URL('world_canopy.glb', server.manifestUrl));
    await assertMissingAsset(new URL('structures/tavern.glb', server.manifestUrl));
    await assertAsset(
      server.manifestUrl,
      'application/json; charset=utf-8',
      Buffer.from(bundle.manifestJson, 'utf8'),
    );
  } finally {
    await server.close();
  }
};

const assertPreparedFromSealed = async (disk: Snapshot, inline: Snapshot): Promise<void> => {
  const options = { previewViews: ['top_wide'] } as const;
  const diskPrepared = await prepareObservation(disk, options);
  const inlinePrepared = await prepareObservation(inline, options);
  assert.equal(diskPrepared.kind, 'world');
  assert.equal(inlinePrepared.kind, 'world');
  assert.equal(diskPrepared.revision, disk.hash);
  assert.equal(inlinePrepared.revision, inline.hash);
  assert.equal(diskPrepared.files, disk.files);
  assert.equal(inlinePrepared.files, inline.files);
  assert.equal(diskPrepared.worldView?.world.heightfield.chunksPerAxis, 2);
  assert.deepEqual(
    diskPrepared.worldView?.world.settlements,
    inlinePrepared.worldView?.world.settlements,
  );
  const full = prepare(disk);
  assert.equal(full.files, disk.files);
  assert.equal(full.product?.kind, 'world');
  const { world, bundle, sourcePath } = full.product;
  assert.deepEqual(world.settlements, diskPrepared.worldView?.world.settlements);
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
  await verifyPreparedAssets(bundle);
  await verifyAbsentCanopy(bundle);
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
    await verifySingleSealInvocation(fixture, temp);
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
