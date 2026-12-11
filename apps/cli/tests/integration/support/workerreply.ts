import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { MessageChannel, Worker } from 'node:worker_threads';
import { buildStandaloneWorkspace, type DirectoryFile } from '@ashfox/engine-core';
import { loadDomainBuildExecutor } from '../../../../../packages/asset-build/src/node/domainEntries';
import { resolveStdLibraryFiles } from '../../../../../packages/asset-build/src/node/stdlib';
import type { executeWorkerTask } from '../../../../../packages/asset-build/src/node/workerTask';

export type WorkerTaskInput = Parameters<typeof executeWorkerTask>[0];
export type Result = Awaited<ReturnType<typeof executeWorkerTask>>;
export const digest = (bytes: Uint8Array): string =>
  createHash('sha256').update(bytes).digest('hex');
export const target = { name: 'primary', format: 'glb', directory: 'dist/primary' } as const;
export const secondTarget = { ...target, name: 'secondary', directory: 'dist/secondary' };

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
      register: require.resolve('../../../../../scripts/tests/tsRegister.js'),
      modulePath: loadDomainBuildExecutor('world').workerModulePath,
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

export type Probe = ReturnType<typeof openProbe>;

export const fixture = (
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

export const showcase = (filePath: string): string =>
  fs.readFileSync(path.join(__dirname, '../../../../../showcase', filePath), 'utf8');

export const targetFiles = (value: Result) => {
  assert.ok(value.kind === 'build-entry' || value.kind === 'build-world');
  return value.targets.flatMap((t) => t.files.map((f) => [f.path, digest(f.bytes)]));
};

export const assertTargetReply = (report: TransferEvidence, required: RegExp): void => {
  const files = report.files.filter((file) => required.test(file.path));
  assert.ok(files.length > 0, `expected reply artifacts matching ${required}`);
  assert.ok(
    files.every((file) => file.transferred),
    `owned ${required} buffers must transfer`,
  );
  assert.ok(report.count > 0);
};

export const runReplyTest = (label: string, run: (probe: Probe) => Promise<void>): void => {
  const probe = openProbe();
  run(probe)
    .finally(() => probe.close())
    .then(() => console.log(label))
    .catch((error) => {
      console.error(error);
      process.exitCode = 1;
    });
};
