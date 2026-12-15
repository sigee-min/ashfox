import { snapshotEnv, restoreEnv } from './environment';
import assert from 'node:assert/strict';
import { waitForMeshoptEncoder } from '@ashfox/engine-core';
import { Readable } from 'node:stream';
import { mock } from 'node:test';
import { dispatchCliCommand } from '../../../src/commands/registry';
import { handleCliFailure } from '../../../src/diagnostics';

export const worker = require.resolve('./observeworker.js');

interface Options {
  readonly stdin?: string | Buffer;
  readonly env?: NodeJS.ProcessEnv;
  readonly cwd?: string;
  readonly timeout?: number;
  readonly executable?: string;
}

let pending = Promise.resolve();
export const commandOutput = (args: readonly string[], options: Options = {}) => {
  const result = pending.then(() => dispatch(args, options));
  pending = result.then(
    () => {},
    () => {},
  );
  return result;
};

const dispatch = async (
  args: readonly string[],
  { stdin = '', env, cwd, timeout = 120000, executable = worker }: Options,
) => {
  await waitForMeshoptEncoder();
  const previousCwd = process.cwd();
  const previous = snapshotEnv();
  const command = args[0] ?? 'help';
  const exit = process.exitCode;
  const deadline = AbortSignal.timeout(timeout);
  const input = Readable.from([Buffer.from(stdin)]);
  const stdout: Buffer[] = [];
  const stderr: Buffer[] = [];
  const capture =
    (chunks: Buffer[]) =>
    (
      chunk: string | Uint8Array,
      encoding?: BufferEncoding | (() => void),
      callback?: () => void,
    ) => {
      if (typeof encoding === 'function') {
        callback = encoding;
        encoding = undefined;
      }
      chunks.push(typeof chunk === 'string' ? Buffer.from(chunk, encoding) : Buffer.from(chunk));
      if (callback) queueMicrotask(callback);
      return true;
    };
  const restore: (() => void)[] = [];
  try {
    const inputMock = mock.getter(process, 'stdin', () => input);
    restore.push(() => inputMock.mock.restore());
    const stdoutMock = mock.method(process.stdout, 'write', capture(stdout));
    restore.push(() => stdoutMock.mock.restore());
    const stderrMock = mock.method(process.stderr, 'write', capture(stderr));
    restore.push(() => stderrMock.mock.restore());
    if (cwd) process.chdir(cwd);
    if (env) restoreEnv(env);
    process.exitCode = 0;
    await dispatchCliCommand({ command, args, executable, signal: deadline }).catch((error) =>
      handleCliFailure(command, args, error),
    );
    deadline.throwIfAborted();
    return {
      status: process.exitCode,
      bytes: Buffer.concat(stdout),
      get stdout() {
        return this.bytes.toString();
      },
      stderr: Buffer.concat(stderr).toString(),
    };
  } finally {
    for (const reset of restore.reverse()) reset();
    restoreEnv(previous);
    process.exitCode = exit;
    process.chdir(previousCwd);
  }
};

export const runJson = async (...args: string[]) => {
  const res = await commandOutput(args, { timeout: 300000 });
  assert.equal(res.status, 0, res.stdout + res.stderr);
  const json = JSON.parse(res.stdout);
  assert.equal(json.ok, true, res.stdout);
  return json;
};

export const checkOutput = async (
  args: readonly string[],
  stdin: string | Buffer,
  status = 0,
  env = process.env,
): Promise<Buffer> => {
  const result = await commandOutput(['check', ...args], { stdin, env });
  assert.equal(result.status, status, args.join(' '));
  return result.bytes;
};

export const assertCheckError = async (
  args: string[],
  code: string,
  message: string,
  stdin: string | Buffer = '{invalid source}',
): Promise<void> => {
  assert.deepEqual(
    JSON.parse(String(await checkOutput(args, stdin, 2))),
    {
      format: 'ashfox-cli-result',
      version: 1,
      command: 'check',
      ok: false,
      result: null,
      diagnostics: [{ severity: 'error', code, message }],
    },
    args.join(' '),
  );
};

export const workspaceReport = async (command: string, input: string, env?: NodeJS.ProcessEnv) => {
  const reply = await commandOutput([command, input, '--json'], { env });
  const report = JSON.parse(reply.stdout);
  assert.equal(report.ok, reply.status === 0, reply.stdout + reply.stderr);
  return report;
};
export const success = (report: Awaited<ReturnType<typeof workspaceReport>>) => {
  assert.equal(report.ok, true, JSON.stringify(report));
  return report.result;
};
