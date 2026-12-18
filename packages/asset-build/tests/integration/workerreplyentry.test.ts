import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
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
import { packWorldBuffer } from '../../../../packages/asset-build/src/node/worldShared';

type WorkerTaskInput = Parameters<typeof executeWorkerTask>[0];
type Result = Awaited<ReturnType<typeof executeWorkerTask>>;
const digest = (bytes: Uint8Array): string => createHash('sha256').update(bytes).digest('hex');
const target = { name: 'primary', format: 'glb', directory: 'dist/primary' } as const;
const secondTarget = { ...target, name: 'secondary', directory: 'dist/secondary' };

const PROBE_SOURCE = `
const { parentPort, workerData } = require('node:worker_threads');
const original = parentPort.postMessage.bind(parentPort);
parentPort.postMessage = (message, transfers = []) => {
  const lengths = new Map(transfers.map(b => [b, b.byteLength]));
  const files = [];
  const inspect = (p, bytes) => { if (bytes) files.push({ path: p, transferred: lengths.has(bytes.buffer) }); };
  const v = message.value;
  for (const t of v?.targets ?? []) for (const f of t.files) inspect(f.path, f.bytes);
  for (const c of v?.chunks ?? []) {
    inspect(c.glbPath, c.draft.binary);
    inspect(c.heightBinPath, c.heightBinBytes);
    inspect(c.navBinPath, c.navBinBytes);
    inspect(c.subBinPath, c.subBinBytes);
  }
  for (const s of v?.sounds ?? []) inspect(s.variant + '.wav', s.wav);
  original(message, transfers);
  workerData.probe.postMessage({
    files,
    count: transfers.length,
    unique: lengths.size,
    detached: transfers.every(b => lengths.get(b) > 0 && b.byteLength === 0),
  });
};
require(workerData.register);
require(workerData.modulePath).startPoolWorker();
`;

const fixture = (
  name: string,
  filePath: string,
  source: string,
  extra: readonly DirectoryFile[] = [],
) => {
  const files = resolveStdLibraryFiles([{ path: filePath, source }, ...extra]);
  const { configJson: configuration } = buildStandaloneWorkspace({
    entries: [{ name, path: filePath }],
    filePaths: files.map((file) => file.path),
  });
  return { configuration, files };
};

const targetFiles = (value: Result) => {
  assert.ok(value.kind === 'build-entry' || value.kind === 'build-world');
  return value.targets.flatMap((t) => t.files.map((f) => [f.path, digest(f.bytes)]));
};

const main = async () => {
  // 1. Owned transfer collection detaches only owned full-buffer views.
  const owned = Uint8Array.of(1, 2, 3);
  const alias = new Uint8Array(owned.buffer);
  const partial = Uint8Array.of(4, 5, 6, 7);
  const shared = new Uint8Array(new SharedArrayBuffer(3));
  const marked = Uint8Array.of(11, 12, 13);
  markAsUntransferable(marked.buffer);
  const views = [owned, alias, partial, partial.subarray(1), shared, marked, new Uint8Array(0)];
  const transfers = collectOwnedTransfers(views);
  assert.deepEqual(transfers, [owned.buffer]);
  const restored = structuredClone(views, { transfer: transfers });
  assert.ok(
    owned.byteLength === 0 &&
      partial.byteLength === 4 &&
      restored[0]!.buffer === restored[1]!.buffer,
  );

  // 2. Persistent worker replies transfer owned binary buffers and preserve byte parity.
  const channel = new MessageChannel();
  const worker = new Worker(PROBE_SOURCE, {
    eval: true,
    env: { ...process.env, ASHFOX_JOBS: '2' },
    workerData: {
      register: require.resolve('../../../../scripts/tests/tsRegister.js'),
      modulePath: loadDomainBuildExecutor('world').workerModulePath,
      probe: channel.port2,
    },
    transferList: [channel.port2],
  });
  const runProbe = async (task: WorkerTaskInput) => {
    const messages = Promise.all([once(worker, 'message'), once(channel.port1, 'message')]);
    worker.postMessage({ id: 1, payload: task });
    const [[reply], [report]] = await messages;
    assert.equal(reply.ok, true, reply.message);
    assert.equal(report.count, report.unique);
    assert.ok(report.detached);
    return {
      value: reply.value as Result,
      report: report as { files: { path: string; transferred: boolean }[]; count: number },
    };
  };
  const showcase = (name: string, folder: string) =>
    fixture(
      name,
      `assets/${folder}/${name}.ashfox`,
      fs.readFileSync(
        path.join(__dirname, '../../../../docs/showcase', `assets/${folder}/${name}.ashfox`),
        'utf8',
      ),
    );
  try {
    for (const task of [
      {
        kind: 'build-model',
        ...showcase('tideline_heron', 'models'),
        targets: [target, secondTarget],
      },
      {
        kind: 'build-sprite',
        ...showcase('seed_pouch', 'sprites'),
        targets: [
          { ...target, format: 'png' },
          { ...secondTarget, format: 'png' },
        ],
      },
      { kind: 'build-vfx', ...showcase('spore_bloom', 'vfx'), targets: [target, secondTarget] },
    ] as readonly WorkerTaskInput[]) {
      const { value, report } = await runProbe(task);
      assert.ok(report.count > 0 && report.files.some((f) => f.transferred));
      assert.deepEqual(targetFiles(value), targetFiles(await executeWorkerTask(task)), task.kind);
    }

    // World & chunk transfers across repeated builds (shared cached PNGs must not detach).
    const worldTask: Extract<WorkerTaskInput, { kind: 'build-world' }> = {
      kind: 'build-world',
      ...fixture(
        'reply_world',
        'reply_world.ashfox',
        `ashfox 1\nworld reply_world {\n  terrain { size = 128u; chunk_size = 64u; streaming = true; seed = 9; }\n  region core { landform = island; at = (0, 0); radius = 56; elevation = 64; climate = temperate; }\n  cave grotto { entrance = (12, 8, 12); path = [(24, 8, 20)]; radius = 3; profile = karst_cavern; }\n}`,
      ),
      targets: [target, secondTarget],
      chunkWorkers: 1,
    };
    const expectedWorld = targetFiles(await executeWorkerTask(worldTask));
    for (const chunkWorkers of [2, 1]) {
      const { value, report } = await runProbe({ ...worldTask, chunkWorkers });
      assert.ok(report.files.some((f) => /\.(glb|bin)$/.test(f.path) && f.transferred));
      assert.deepEqual(targetFiles(value), expectedWorld);
    }
    const prepared = prepareWorldWorkspaceEntry(worldTask.configuration, worldTask.files);
    assert.ok(prepared.ok);
    const chunkTask: WorkerTaskInput = {
      kind: 'build-world-chunk',
      worldKey: 'reply-world-chunks',
      ...packWorldBuffer(prepared.world, true),
      coordinates: [
        [0, 0],
        [1, 1],
      ],
    };
    const chunks = await runProbe(chunkTask);
    assert.equal(chunks.report.files.length, 7);
    assert.ok(chunks.report.files.some((f) => /\.sub\.bin$/.test(f.path) && f.transferred));

    // Sound worker transfer + quality gate enforcement.
    const plannedSound = (
      name: string,
      src: string,
      entryTargets: PlannedEntry['targets'] = [],
    ): PlannedEntry => {
      const { files, configuration } = fixture(name, `${name}.ashfox`, src);
      const entry = { packageName: 'standalone', entryName: name };
      return {
        key: entrySelectorKey(entry),
        kind: 'sound',
        entry,
        sourcePath: `${name}.ashfox`,
        closurePaths: files.map((f) => f.path),
        files,
        subConfigJson: configuration,
        closureHash: '',
        targets: entryTargets,
        preparedSound: prepareNodeSound(
          new Map(files.map((f) => [f.path, f])),
          `${name}.ashfox`,
          name,
        ),
      };
    };
    const wavTarget = [{ ...target, format: 'wav' as const }];
    const good = plannedSound(
      'leaf_steps',
      fs.readFileSync(
        path.join(__dirname, '../../../../docs/showcase/assets/sounds/leaf_steps.ashfox'),
        'utf8',
      ),
      wavTarget,
    );
    const badSrc = `ashfox 1\nsound bare_beep { profile = ui; duration = 0.5s; seed = 1; voice sine : osc { waveform = sine; pitch = 440hz; gain { env = ad; attack = 10ms; peak = 0.8; } } seq s { step n { voice = sine; at = 0s; duration = 480ms; } } variants { a = 1; b = 2; } master { gain = -6db; peak = -3db; } }`;
    const bad = plannedSound('bare_beep', badSrc, wavTarget);
    const badCheckOnly = plannedSound('bare_beep', badSrc);
    const expectedGood = compileSoundRecipe(good.preparedSound!.resolvedRecipe, good.sourcePath);
    const soundReply = await runProbe({
      kind: 'build-sound',
      entryPath: good.sourcePath,
      resolvedRecipe: good.preparedSound!.resolvedRecipe,
      auditTarget: 'primary',
    });
    assert.ok(soundReply.value.kind === 'build-sound' && soundReply.report.count === 2);
    assert.deepEqual(
      soundReply.value.sounds.map((s) => digest(s.wav)),
      expectedGood.map((s) => digest(s.wav)),
    );

    const pool = createWorkerPool(
      loadDomainBuildExecutor('sound').workerModulePath,
      2,
      undefined,
      1,
      true,
    );
    const cache = { enabled: false, directory: '', fingerprint: '' };
    const resolved = new Map<string, ResolvedBuildEntry>();
    try {
      await resolveUncachedSoundBuilds([good], cache, resolved, pool);
      assert.equal(resolved.get(good.key)?.state, 'built');
      await resolveUncachedSoundBuilds([badCheckOnly], cache, resolved, pool);
      assert.equal(resolved.get(badCheckOnly.key)?.state, 'checked');
      resolved.delete(badCheckOnly.key);
      const badAudit = evaluateSoundQuality(
        compileSoundRecipe(bad.preparedSound!.resolvedRecipe, bad.sourcePath),
      );
      await assert.rejects(resolveUncachedSoundBuilds([bad], cache, resolved, pool), {
        code: 'quality.gate',
        exitCode: 3,
        message: formatSoundGateFailure('primary', badAudit),
      });
    } finally {
      await pool.close();
    }
  } finally {
    channel.port1.close();
    await worker.terminate();
  }
  console.log('worker replies, owned transfers, and sound quality gate ok');
};

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
