import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { mock } from 'node:test';
import { markAsUntransferable, MessageChannel, Worker } from 'node:worker_threads';
import {
  compileSoundRecipe,
  evaluateSoundQuality,
  formatSoundGateFailure,
} from '@ashfox/audio-core';
import {
  buildStandaloneWorkspace,
  prepareWorldWorkspaceEntry,
  type DirectoryFile,
} from '@ashfox/engine-core';
import type { Artifact } from '../../../../packages/asset-build/src/bundle/contract';
import type { ResolvedBuildEntry } from '../../../../packages/asset-build/src/node/bundleCache';
import { loadDomainBuildExecutor } from '../../../../packages/asset-build/src/node/domainEntries';
import type { PlannedEntry } from '../../../../packages/asset-build/src/node/entryPlan';
import { entrySelectorKey } from '../../../../packages/asset-build/src/node/planLayout';
import { resolveUncachedSoundBuilds } from '../../../../packages/asset-build/src/node/soundCompile';
import { prepareNodeSound } from '../../../../packages/asset-build/src/node/soundPlan';
import { resolveStdLibraryFiles } from '../../../../packages/asset-build/src/node/stdlib';
import {
  collectOwnedTransfers,
  createWorkerPool,
} from '../../../../packages/asset-build/src/node/workerPool';
import { executeWorkerTask } from '../../../../packages/asset-build/src/node/workerTask';

type WorkerTaskInput = Parameters<typeof executeWorkerTask>[0];
import { packWorldBuffer } from '../../../../packages/asset-build/src/node/worldShared';

type Result = Awaited<ReturnType<typeof executeWorkerTask>>;
const digest = (bytes: Uint8Array): string => createHash('sha256').update(bytes).digest('hex');
const target = { name: 'primary', format: 'glb', directory: 'dist/primary' } as const;
const secondTarget = { ...target, name: 'secondary', directory: 'dist/secondary' };

// Observe the actual reply postMessage calls inside a persistent worker, including sender
// detachment after delivery. The separate probe port never carries compiled binary data.
const PROBE_SOURCE = `
const { parentPort, workerData } = require('node:worker_threads');
const original = parentPort.postMessage.bind(parentPort);
parentPort.postMessage = (message, transfers = []) => {
  const lengths = new Map(transfers.map(buffer => [buffer, buffer.byteLength]));
  const files = [];
  const inspect = (path, bytes) => {
    if (bytes) files.push({ path, transferred: lengths.has(bytes.buffer) });
  };
  const value = message.value;
  if (value?.targets) {
    for (const target of value.targets) {
      for (const file of target.files) inspect(file.path, file.bytes);
    }
  }
  if (value?.chunks) {
    for (const c of value.chunks) {
      inspect(c.glbPath, c.glbBytes);
      inspect(c.heightBinPath, c.heightBinBytes);
      inspect(c.navBinPath, c.navBinBytes);
      inspect(c.subBinPath, c.subBinBytes);
    }
  }
  if (value?.sounds) {
    for (const sound of value.sounds) inspect(sound.variant + '.wav', sound.wav);
  }
  original(message, transfers);
  workerData.probe.postMessage({
    files,
    count: transfers.length,
    unique: lengths.size,
    detached: transfers.every(buffer => lengths.get(buffer) > 0 && buffer.byteLength === 0),
  });
};
require(workerData.register);
require(workerData.modulePath).startPoolWorker();
`;

interface TransferEvidence {
  readonly files: readonly { readonly path: string; readonly transferred: boolean }[];
  readonly count: number;
  readonly unique: number;
  readonly detached: boolean;
}

const openProbe = () => {
  const channel = new MessageChannel();
  const worker = new Worker(PROBE_SOURCE, {
    eval: true,
    env: { ...process.env, ASHFOX_JOBS: '2' },
    workerData: {
      register: require.resolve('../../../../scripts/tests/tsRegister.js'),
      modulePath: loadDomainBuildExecutor(['world']).workerModulePath,
      probe: channel.port2,
    },
    transferList: [channel.port2],
  });
  return {
    run: async (task: WorkerTaskInput) => {
      const messages = Promise.all([once(worker, 'message'), once(channel.port1, 'message')]);
      worker.postMessage({ id: 1, payload: task });
      const [[reply], [evidence]] = await messages;
      assert.equal(reply.ok, true, reply.message);
      const report: TransferEvidence = evidence;
      assert.equal(report.count, report.unique, 'transfer each backing store once');
      assert.ok(report.detached, 'listed buffers must detach on the sender');
      return { value: reply.value as Result, report };
    },
    close: async () => {
      channel.port1.close();
      await worker.terminate();
    },
  };
};

type Probe = ReturnType<typeof openProbe>;

const assertOwnedTransfers = (): void => {
  const owned = Uint8Array.of(1, 2, 3);
  const alias = new Uint8Array(owned.buffer);
  const partial = Uint8Array.of(4, 5, 6, 7);
  const offset = partial.subarray(1);
  const prefix = partial.subarray(0, 3);
  const shared = new Uint8Array(new SharedArrayBuffer(3));
  shared.set([8, 9, 10]);
  const empty = new Uint8Array(0);
  const marked = Uint8Array.of(11, 12, 13);
  markAsUntransferable(marked.buffer);
  for (const partialViews of [
    [partial, offset, prefix],
    [offset, prefix, partial],
  ]) {
    const views = [owned, alias, ...partialViews, shared, marked, empty];
    const transfers = collectOwnedTransfers(views);
    assert.equal(transfers.length, 1);
    assert.equal(transfers[0], owned.buffer);
  }
  const views = [owned, alias, partial, prefix, offset, shared, marked, empty];
  const expected = views.map(digest);
  const restored = structuredClone(views, { transfer: collectOwnedTransfers(views) });
  assert.equal(owned.byteLength, 0);
  assert.equal(alias.byteLength, 0);
  assert.equal(partial.byteLength, 4);
  assert.equal(shared.byteLength, 3);
  assert.equal(marked.byteLength, 3);
  assert.equal(restored[0]!.buffer, restored[1]!.buffer);
  assert.equal(restored[2]!.buffer, restored[3]!.buffer);
  assert.equal(restored[2]!.buffer, restored[4]!.buffer);
  assert.deepEqual(restored.map(digest), expected);
};

const fixture = (
  name: string,
  filePath: string,
  source: string,
  additionalFiles: readonly DirectoryFile[] = [],
) => {
  const files = resolveStdLibraryFiles([{ path: filePath, source }, ...additionalFiles]);
  const { configJson: configuration } = buildStandaloneWorkspace({
    entries: [{ name, path: filePath }],
    filePaths: files.map((file) => file.path),
  });
  return { configuration, files };
};

const showcase = (filePath: string): string =>
  fs.readFileSync(path.join(__dirname, '../../../../showcase', filePath), 'utf8');

const showcaseFixture = (name: string, folder: string) => {
  const filePath = `assets/${folder}/${name}.ashfox`;
  return fixture(name, filePath, showcase(filePath));
};

const targetFiles = (value: Result) => {
  assert.ok(value.kind === 'build-entry' || value.kind === 'build-world');
  return value.targets.flatMap((t) => t.files.map((f) => [f.path, digest(f.bytes)]));
};

const assertTargetReply = (report: TransferEvidence, required: RegExp): void => {
  const files = report.files.filter((file) => required.test(file.path));
  assert.ok(files.length > 0, `expected reply artifacts matching ${required}`);
  assert.ok(
    files.every((file) => file.transferred),
    `owned ${required} buffers must transfer`,
  );
  assert.ok(report.count > 0);
};

const assertBuildEntries = async (probe: Probe): Promise<void> => {
  const entries: readonly WorkerTaskInput[] = [
    {
      kind: 'build-model',
      ...showcaseFixture('wall_lantern', 'models'),
      targets: [target, secondTarget],
    },
    {
      kind: 'build-sprite',
      ...showcaseFixture('iron_sword', 'sprites'),
      targets: [
        { ...target, format: 'png' },
        { ...secondTarget, format: 'png' },
      ],
    },
    {
      kind: 'build-structure',
      ...showcaseFixture('oak_sapling', 'structures'),
      targets: [target, secondTarget],
    },
    {
      kind: 'build-vfx',
      ...showcaseFixture('hearth_embers', 'vfx'),
      targets: [target, secondTarget],
    },
  ];
  for (const task of entries) {
    const local = await executeWorkerTask(task);
    const { value, report } = await probe.run(task);
    assertTargetReply(report, task.kind === 'build-sprite' ? /\.png$/ : /\.glb$/);
    if (task.kind === 'build-vfx') assertTargetReply(report, /\.png$/);
    assert.deepEqual(targetFiles(value), targetFiles(local), task.kind);
  }
  const task = entries[0]!;
  assert.equal(task.kind, 'build-model');
  const { value, report } = await probe.run({
    kind: 'check-entry',
    configuration: task.configuration,
    files: task.files,
  });
  assert.equal(value.kind, 'check-entry');
  assert.equal(report.count, 0);
};

const WORLD_SOURCE = `ashfox 1
world reply_world {
  terrain { size = 128u; chunk_size = 64u; streaming = true; seed = 9; }
  region core { landform = island; at = (0, 0); radius = 56; elevation = 64; climate = temperate; }
  cave grotto { entrance = (12, 8, 12); path = [(24, 8, 20)]; radius = 3; profile = karst_cavern; }
}`;

const chunkHashes = (value: Result) => {
  assert.equal(value.kind, 'build-world-chunk');
  return value.chunks.map((chunk) => [
    chunk.cx,
    chunk.cz,
    digest(chunk.glbBytes),
    digest(chunk.heightBinBytes),
    digest(chunk.navBinBytes),
    chunk.subBinBytes ? digest(chunk.subBinBytes) : null,
  ]);
};

const WORLD_PNG_NAMES = [
  'terrain_base',
  'terrain_mr',
  'terrain_normal',
  'terrain_ao_lut',
  'flora_base',
  'leaf_base',
];

type WorldTask = Extract<WorkerTaskInput, { kind: 'build-world' }>;

const assertWorldAtlasReplies = async (
  probe: Probe,
  task: WorldTask,
  disposableNames: readonly string[],
): Promise<void> => {
  const localBytes = targetFiles(await executeWorkerTask(task));
  // Reuse the worker: detaching cached atlas bytes corrupts later builds, whereas
  // newly encoded PNGs must transfer on every build (including across multiple targets).
  for (let run = 0; run < 2; run += 1) {
    const { value, report } = await probe.run({ ...task, chunkWorkers: run === 0 ? 2 : 1 });
    assert.equal(value.kind, 'build-world');
    assertTargetReply(report, /\.(glb|bin)$/);
    const textures = report.files.filter((f) => f.path.endsWith('.png'));
    assert.equal(textures.length, WORLD_PNG_NAMES.length * task.targets.length);
    for (const name of WORLD_PNG_NAMES) {
      const path = `chunks/textures/${name}.png`;
      const copies = textures.filter((f) => f.path === path);
      assert.equal(copies.length, task.targets.length, path);
      assert.ok(
        copies.every((f) => f.transferred === disposableNames.includes(name)),
        `${path} must be ${disposableNames.includes(name) ? 'transferred' : 'retained'}`,
      );
      const first: Artifact = value.targets[0]!.files.find((f) => f.path === path)!;
      const second: Artifact = value.targets[1]!.files.find((f) => f.path === path)!;
      assert.equal(first.bytes.buffer, second.bytes.buffer, `${path} backing store is shared`);
    }
    assert.deepEqual(targetFiles(value), localBytes);
  }
};

const assertWorldReplies = async (probe: Probe): Promise<void> => {
  const worldFixture = fixture('reply_world', 'reply_world.ashfox', WORLD_SOURCE);
  const prepared = prepareWorldWorkspaceEntry(worldFixture.configuration, worldFixture.files);
  assert.ok(prepared.ok, prepared.ok ? undefined : JSON.stringify(prepared.diagnostics));
  const chunkTask: WorkerTaskInput = {
    kind: 'build-world-chunk',
    worldKey: 'reply-world-chunks',
    ...packWorldBuffer(prepared.world, true),
    coordinates: [
      [0, 0],
      [1, 1],
    ],
  };
  const chunks = await probe.run(chunkTask);
  assertTargetReply(chunks.report, /\.(glb|bin)$/);
  assert.equal(chunks.report.files.length, 7);
  assertTargetReply(chunks.report, /\.sub\.bin$/);
  assert.deepEqual(chunkHashes(chunks.value), chunkHashes(await executeWorkerTask(chunkTask)));
  const task: WorldTask = {
    kind: 'build-world',
    ...worldFixture,
    targets: [target, secondTarget],
    chunkWorkers: 1,
  };
  await assertWorldAtlasReplies(probe, task, []);
  await assertWorldAtlasReplies(probe, { ...task, settings: { blocks: { tilePx: 64 } } }, [
    'terrain_base',
    'terrain_mr',
    'terrain_normal',
  ]);

  const floraPath = 'assets/sprites/flora/short_grass.ashfox';
  const flora = fixture('reply_world', 'reply_world.ashfox', WORLD_SOURCE, [
    { path: floraPath, source: showcase(floraPath).replace('34px, 22px', '34px, 18px') },
  ]);
  await assertWorldAtlasReplies(probe, { ...task, ...flora }, ['flora_base']);
};

const BAD_SOUND = `ashfox 1
sound bare_beep {
  profile = ui;
  duration = 0.5s;
  seed = 1;
  voice sine : osc {
    waveform = sine;
    pitch = 440hz;
    gain { env = ad; attack = 10ms; peak = 0.8; }
  }
  seq s { step n { voice = sine; at = 0s; duration = 480ms; } }
  variants { a = 1; b = 2; }
  master { gain = -6db; peak = -3db; }
}`;

const plannedSound = (name: string, source: string): PlannedEntry => {
  const sourcePath = `${name}.ashfox`;
  const { files, configuration } = fixture(name, sourcePath, source);
  return {
    kind: 'sound',
    entry: { packageName: 'standalone', entryName: name },
    sourcePath,
    closurePaths: files.map((file) => file.path),
    files,
    subConfigJson: configuration,
    closureHash: '',
    preparedSound: prepareNodeSound(
      new Map(files.map((file) => [file.path, file])),
      sourcePath,
      name,
    ),
  };
};

const assertSoundReply = async (probe: Probe, entry: PlannedEntry, auditTarget: string | null) => {
  const resolvedRecipe = entry.preparedSound!.resolvedRecipe;
  const expected = compileSoundRecipe(resolvedRecipe, entry.sourcePath);
  const audit = evaluateSoundQuality(expected);
  const { value, report } = await probe.run({
    kind: 'build-sound',
    entryPath: entry.sourcePath,
    resolvedRecipe,
    auditTarget,
  });
  assert.equal(value.kind, 'build-sound');
  assertTargetReply(report, /\.wav$/);
  assert.equal(report.count, 2);
  assert.equal(value.sounds.length, 2);
  assert.deepEqual(
    value.sounds.map((s) => [s.variant, digest(s.wav)]),
    expected.map((s) => [s.variant, digest(s.wav)]),
  );
  assert.deepEqual(
    value.audit,
    auditTarget === null ? null : { targetName: auditTarget, passed: true },
  );
  return { expected, audit };
};

const assertSoundBuilds = async (probe: Probe): Promise<void> => {
  const good = plannedSound('claw_hit', showcase('assets/sounds/claw_hit.ashfox'));
  const bad = plannedSound('bare_beep', BAD_SOUND);
  const first = await assertSoundReply(probe, good, 'primary');
  // A check-only synthesis does not enforce delivery quality, even for identical variants.
  const second = await assertSoundReply(probe, bad, null);
  assert.ok(first.audit.passed, formatSoundGateFailure('primary', first.audit));
  assert.ok(
    second.audit.hardGates.some((gate) => gate.id === 'variant_distinctness' && !gate.passed),
  );
  const pool = createWorkerPool(
    loadDomainBuildExecutor(['sound']).workerModulePath,
    2,
    undefined,
    1,
    true,
  );
  const post = mock.method(Worker.prototype, 'postMessage');
  const dispatched = () =>
    post.mock.calls.filter(
      ({ arguments: [message] }) => message != null && Object.hasOwn(message, 'payload'),
    );
  const cache = { enabled: false, directory: '', fingerprint: '' };
  const resolved = new Map<string, ResolvedBuildEntry>();
  const targets = new Map(
    [good, bad].map((entry) => [
      entrySelectorKey(entry.entry),
      [{ ...target, format: 'wav' as const }],
    ]),
  );
  try {
    await resolveUncachedSoundBuilds([good], targets, cache, resolved, pool);
    assert.equal(dispatched().length, 1, 'one synthesis request, no WAV audit roundtrip');
    const payload = dispatched()[0]!.arguments[0].payload;
    assert.equal(payload.kind, 'build-sound');
    assert.equal(payload.auditTarget, 'primary');
    assert.equal(Object.hasOwn(payload, 'sounds'), false);
    const result = resolved.get(entrySelectorKey(good.entry));
    assert.ok(result?.state === 'built' && result.productKind === 'sound');
    assert.deepEqual(
      result.sounds.map((s) => digest(s.wav)),
      first.expected.map((s) => digest(s.wav)),
    );
    post.mock.resetCalls();
    await resolveUncachedSoundBuilds([bad], new Map(), cache, resolved, pool);
    const check = resolved.get(entrySelectorKey(bad.entry));
    assert.ok(check?.state === 'checked' && check.productKind === 'sound');
    assert.equal(Object.hasOwn(check, 'metadata'), false);
    assert.equal(Object.hasOwn(check, 'targets'), false);
    assert.equal(Object.hasOwn(check, 'sounds'), false);
    resolved.delete(entrySelectorKey(bad.entry));
    post.mock.resetCalls();
    await assert.rejects(resolveUncachedSoundBuilds([bad], targets, cache, resolved, pool), {
      code: 'quality.gate',
      exitCode: 3,
      message: formatSoundGateFailure('primary', second.audit),
    });
    assert.equal(dispatched().length, 1, 'failed multi-variant audit needs only synthesis');
    assert.equal(resolved.has(entrySelectorKey(bad.entry)), false);
  } finally {
    post.mock.restore();
    await pool.close();
  }
};

const runTests = async (): Promise<void> => {
  assertOwnedTransfers();
  const probe = openProbe();
  try {
    await assertBuildEntries(probe);
    await assertWorldReplies(probe);
    await assertSoundBuilds(probe);
  } finally {
    await probe.close();
  }
};

runTests()
  .then(() => console.log('worker reply transfer and sound audit tests ok'))
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
